import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import { deploy, list, MARKER, normalizeOptions, rollback } from '../src/core.mjs'
import { startMock1Panel } from './mock-1panel.mjs'

let fixtures
before(() => {
  fixtures = mkdtempSync(join(tmpdir(), 'deploy-1panel-fixture-'))
  const site = join(fixtures, 'site')
  mkdirSync(join(site, 'assets', 'nested'), { recursive: true })
  writeFileSync(join(site, 'index.html'), '<h1>hello</h1>\n')
  writeFileSync(join(site, 'assets', 'app.js'), 'console.log(1)\n')
  writeFileSync(join(site, 'assets', 'nested', `${'long-name-'.repeat(12)}.css`), 'a{}\n')
  // Incompressible, so the archive spans several 64 KiB chunks.
  writeFileSync(join(site, 'assets', 'blob.bin'), randomBytes(300 * 1024))
  mkdirSync(join(fixtures, 'empty'))
})
after(() => rmSync(fixtures, { recursive: true, force: true }))

let mock
afterEach(async () => {
  await mock?.close()
  mock = undefined
  logs.length = 0
})

const logs = []
function options(overrides = {}) {
  return {
    baseUrl: mock.url,
    apiKey: mock.apiKey,
    site: mock.site,
    dir: join(fixtures, 'site'),
    sha: 'aaaaaaa1234',
    chunkSize: 64 * 1024,
    retryDelayMs: 1,
    pollIntervalMs: 10,
    extractTimeoutMs: 10_000,
    verifyTimeoutMs: 500,
    log: (...args) => logs.push(args.join(' ')),
    ...overrides,
  }
}

const at = minute => new Date(Date.UTC(2026, 11, 8, 10, minute, 0))

describe('options', () => {
  it('requires base URL, key and site', () => {
    assert.throws(() => normalizeOptions({ apiKey: 'k', site: 's' }), /base URL is not set/)
    assert.throws(() => normalizeOptions({ baseUrl: 'u', site: 's' }), /API key is not set/)
    assert.throws(() => normalizeOptions({ baseUrl: 'u', apiKey: 'k' }), /site is not set/)
  })
  it('validates signature and keep', () => {
    const base = { baseUrl: 'u', apiKey: 'k', site: 's' }
    assert.throws(() => normalizeOptions({ ...base, signature: 'sha1' }), /md5 or hmac-sha256/)
    assert.throws(() => normalizeOptions({ ...base, keep: '1' }), /keep must be/)
    assert.equal(normalizeOptions({ ...base, signature: 'HMAC-SHA256', keep: '3' }).keep, 3)
    assert.equal(normalizeOptions({ ...base, signature: '' }).signature, 'md5')
  })
})

describe('deploy', () => {
  it('uploads in chunks, extracts and switches the website (md5)', async () => {
    mock = await startMock1Panel()
    const result = await deploy(options({ now: at(0), verifyUrl: mock.siteUrl, runUrl: 'https://ci/run/1' }))

    assert.equal(result.release, '20261208100000-aaaaaaa')
    assert.equal(result.previous, null)
    assert.equal(mock.state.website.siteDir, `/releases/${result.release}`)
    assert.equal(mock.state.reloads, 1)

    const dir = mock.releasePath(result.release)
    assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), '<h1>hello</h1>\n')
    assert.ok(existsSync(join(dir, 'assets', 'nested', `${'long-name-'.repeat(12)}.css`)))
    const marker = JSON.parse(readFileSync(join(dir, MARKER), 'utf8'))
    assert.equal(marker.release, result.release)
    assert.equal(marker.commit, 'aaaaaaa1234')
    assert.equal(marker.run, 'https://ci/run/1')

    // Several chunks; every one but the last answered with an empty body.
    assert.ok(mock.state.chunkResponses.length >= 5, `chunks: ${mock.state.chunkResponses}`)
    assert.deepEqual(new Set(mock.state.chunkResponses.slice(0, -1)), new Set(['empty']))
    assert.equal(mock.state.chunkResponses.at(-1), 'json')

    assert.deepEqual(mock.state.ownershipErrors, [], 'archive entries must be owned by root')
    assert.deepEqual(mock.state.taskErrors, [])
    // The uploaded archive is cleaned up.
    assert.ok(!existsSync(mock.local(`${mock.state.website.sitePath}/.deploy/${result.release}.tar.gz`)))
  })

  it('signs with hmac-sha256 and a key id', async () => {
    mock = await startMock1Panel({ keyId: '42' })
    const result = await deploy(options({ now: at(0), signature: 'hmac-sha256', keyId: '42' }))
    assert.equal(mock.state.website.siteDir, `/releases/${result.release}`)
  })

  it('accepts the base URL with /api/v2 and a trailing slash', async () => {
    mock = await startMock1Panel()
    const result = await list(options({ baseUrl: `${mock.url}/api/v2/` }))
    assert.deepEqual(result.releases, [])
  })

  it('fails clearly on a wrong key', async () => {
    mock = await startMock1Panel()
    await assert.rejects(deploy(options({ apiKey: 'wrong' })), /HTTP 401, code 401/)
    await assert.rejects(deploy(options({ signature: 'hmac-sha256', keyId: 'other' })), /HTTP 401/)
  })

  it('treats a lost response to the last chunk as success when the file is there', async () => {
    mock = await startMock1Panel({ faults: { dropLastChunkResponse: true } })
    const result = await deploy(options({ now: at(0) }))
    assert.equal(mock.state.website.siteDir, `/releases/${result.release}`)
    assert.ok(mock.state.chunkResponses.includes('dropped'))
    assert.ok(logs.some(l => l.includes('merged archive is on the server')))
  })

  it('retries a failed chunk', async () => {
    mock = await startMock1Panel({ faults: { failChunk: 1, failChunkTimes: 2 } })
    const result = await deploy(options({ now: at(0) }))
    assert.equal(mock.state.website.siteDir, `/releases/${result.release}`)
    assert.ok(logs.some(l => l.includes('chunk 2/') && l.includes('retrying')))
  })

  it('waits for the asynchronous extraction to finish before switching', async () => {
    mock = await startMock1Panel({ copyDelayMs: 60 })
    const result = await deploy(options({ now: at(0) }))
    // Switching happened only after the marker, which is copied last.
    assert.ok(existsSync(join(mock.releasePath(result.release), MARKER)))
    assert.ok(existsSync(join(mock.releasePath(result.release), 'assets', 'app.js')))
    const switchedAt = mock.state.requests.indexOf('POST /websites/dir/update')
    const decompressAt = mock.state.requests.indexOf('POST /files/decompress')
    const checks = mock.state.requests.slice(decompressAt, switchedAt).filter(r => r === 'POST /files/check')
    assert.ok(checks.length >= 2, 'polled /files/check more than once')
  })

  it('keeps only the newest releases', async () => {
    mock = await startMock1Panel()
    const releases = []
    for (let i = 0; i < 4; i++)
      releases.push((await deploy(options({ now: at(i), sha: `${i}abcdef`, keep: 2 }))).release)
    const { live, releases: left } = await list(options())
    assert.deepEqual(left, releases.slice(-2))
    assert.equal(live, releases.at(-1))
  })

  it('refuses a dir without index.html before touching the server', async () => {
    mock = await startMock1Panel()
    await assert.rejects(deploy(options({ dir: join(fixtures, 'empty') })), /has no index\.html/)
    assert.ok(!mock.state.requests.some(r => r.includes('chunkupload')))
  })

  it('refuses to overwrite an existing release', async () => {
    mock = await startMock1Panel()
    await deploy(options({ now: at(0) }))
    await assert.rejects(deploy(options({ now: at(0) })), /already exists/)
  })

  it('fails when the public site does not report the new release', async () => {
    mock = await startMock1Panel({ faults: { staleSite: true } })
    await assert.rejects(deploy(options({ now: at(0), verifyUrl: mock.siteUrl })), /did not report .* \(serves release stale\)/)
  })

  it('rejects a website that is not static or does not exist', async () => {
    mock = await startMock1Panel({ type: 'proxy' })
    await assert.rejects(deploy(options()), /of type proxy, expected static/)
    await assert.rejects(deploy(options({ site: 'other.test' })), /No website "other\.test"/)
  })

  it('finds the website by alias', async () => {
    mock = await startMock1Panel()
    const result = await deploy(options({ now: at(0), site: 'site-test' }))
    assert.equal(mock.state.website.siteDir, `/releases/${result.release}`)
  })
})

describe('cleanup', () => {
  it('removes the uploaded archive when extraction does not finish', async () => {
    mock = await startMock1Panel({ copyDelayMs: 300 })
    await assert.rejects(deploy(options({ now: at(0), extractTimeoutMs: 50 })), /Timed out waiting/)
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/.deploy`)), [])
  })
})

describe('extraction order', () => {
  it('waits for top-level names that the panel copies after the marker', async () => {
    mock = await startMock1Panel({ copyDelayMs: 40 })
    const site = join(fixtures, 'late')
    mkdirSync(site, { recursive: true })
    writeFileSync(join(site, 'index.html'), '<h1>late</h1>\n')
    writeFileSync(join(site, '文档.html'), 'x\n')
    const result = await deploy(options({ dir: site, now: at(0) }))
    // Copied after ~deploy.json; the deploy must not have switched before it was there.
    assert.ok(existsSync(join(mock.releasePath(result.release), '文档.html')))
    assert.ok(logs.some(line => line.includes('sorts after ~deploy.json')))
  })
})

describe('rollback', () => {
  it('goes back one release, or to a named one, and verifies', async () => {
    mock = await startMock1Panel()
    const ids = []
    for (let i = 0; i < 3; i++)
      ids.push((await deploy(options({ now: at(i), sha: `${i}abcdef` }))).release)

    const back = await rollback(options({ verifyUrl: mock.siteUrl }))
    assert.deepEqual(back, { release: ids[1], previous: ids[2], changed: true })
    assert.equal(mock.state.website.siteDir, `/releases/${ids[1]}`)

    const named = await rollback(options({ to: ids[2] }))
    assert.equal(named.release, ids[2])
    assert.equal(mock.state.website.siteDir, `/releases/${ids[2]}`)

    const same = await rollback(options({ to: ids[2] }))
    assert.equal(same.changed, false)
  })

  it('explains what is available when it cannot roll back', async () => {
    mock = await startMock1Panel()
    await assert.rejects(rollback(options()), /No release before the live one; available: none/)
    const { release } = await deploy(options({ now: at(0) }))
    await assert.rejects(rollback(options()), new RegExp(`No release before ${release}`))
    await assert.rejects(rollback(options({ to: '20200101000000-nope' })), /not found; available: /)
  })
})

describe('subpath', () => {
  const fetchJson = async url => (await fetch(url)).json()

  it('deploys sub-sites of one website independently behind relative symlinks', async () => {
    mock = await startMock1Panel()
    const table = await deploy(options({ subpath: 'table', now: at(0), verifyUrl: mock.siteUrl }))
    const gantt = await deploy(options({ subpath: 'gantt', now: at(1), sha: 'bbbbbbb', verifyUrl: mock.siteUrl }))

    assert.equal(table.release, '20261208100000-aaaaaaa')
    assert.equal(table.previous, null)
    // The website's run directory and nginx config are never touched.
    assert.equal(mock.state.website.siteDir, '/')
    assert.equal(mock.state.reloads, 0)
    assert.deepEqual(mock.state.taskErrors, [])
    assert.deepEqual(mock.state.ownershipErrors, [])

    // Relative, so it resolves inside the OpenResty container too.
    assert.ok(lstatSync(mock.subLinkPath('table')).isSymbolicLink())
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${table.release}`)
    assert.equal(readFileSync(join(mock.subLinkPath('table'), 'index.html'), 'utf8'), '<h1>hello</h1>\n')
    assert.equal((await fetchJson(`${mock.siteUrl}/table/${MARKER}`)).release, table.release)
    assert.equal((await fetchJson(`${mock.siteUrl}/gantt/${MARKER}`)).release, gantt.release)
    // The default page of the website is still there.
    assert.equal(await (await fetch(`${mock.siteUrl}/`)).text(), '<h1>default</h1>\n')

    // Nothing is left behind in the upload directory.
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/.deploy`)), [])
  })

  it('replaces the live symlink in one move and leaves the other sub-site alone', async () => {
    mock = await startMock1Panel()
    const first = await deploy(options({ subpath: 'table', now: at(0) }))
    const gantt = await deploy(options({ subpath: 'gantt', now: at(1), sha: 'bbbbbbb' }))
    const second = await deploy(options({ subpath: 'table', now: at(2), sha: 'ccccccc', verifyUrl: mock.siteUrl }))

    assert.equal(second.previous, first.release)
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${second.release}`)
    assert.equal(readlinkSync(mock.subLinkPath('gantt')), `.releases/gantt/${gantt.release}`)
    // The new link landed on the old one, not inside the directory it pointed to.
    assert.ok(!existsSync(join(mock.subReleasePath('table', first.release), 'table')))
    assert.equal(mock.state.moves.length, 3)
    assert.deepEqual(mock.state.taskErrors, [])

    assert.deepEqual(await list(options({ subpath: 'table' })), {
      siteDir: '/',
      subpath: 'table',
      live: second.release,
      releases: [first.release, second.release],
    })
    assert.deepEqual((await list(options({ subpath: 'gantt' }))).releases, [gantt.release])
  })

  it('rolls a sub-site back and prunes only its own releases', async () => {
    mock = await startMock1Panel()
    const gantt = await deploy(options({ subpath: 'gantt', now: at(0), sha: 'bbbbbbb' }))
    const a = await deploy(options({ subpath: 'table', now: at(1), keep: 2 }))
    const b = await deploy(options({ subpath: 'table', now: at(2), keep: 2, sha: 'ccccccc' }))
    const c = await deploy(options({ subpath: 'table', now: at(3), keep: 2, sha: 'ddddddd' }))
    assert.deepEqual(c.removed, [a.release])
    assert.ok(!existsSync(mock.subReleasePath('table', a.release)))
    assert.ok(existsSync(mock.subReleasePath('gantt', gantt.release)))

    const back = await rollback(options({ subpath: 'table', verifyUrl: mock.siteUrl }))
    assert.deepEqual(back, { release: b.release, previous: c.release, changed: true })
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${b.release}`)
    assert.equal((await rollback(options({ subpath: 'table', to: b.release }))).changed, false)
    await assert.rejects(rollback(options({ subpath: 'gantt' })), /No release before/)
  })

  it('refuses a real directory in the way, a whole-site run directory and bad names', async () => {
    mock = await startMock1Panel()
    mkdirSync(mock.subLinkPath('table'))
    await assert.rejects(deploy(options({ subpath: 'table', now: at(0) })), /exists and is not a symlink/)
    assert.ok(lstatSync(mock.subLinkPath('table')).isDirectory())

    await deploy(options({ now: at(1) }))
    await assert.rejects(deploy(options({ subpath: 'gantt', now: at(2) })), /Sub-sites need a fixed run directory/)

    for (const subpath of ['a/b', '../x', '.hidden', 'releases'])
      assert.throws(() => normalizeOptions({ baseUrl: 'u', apiKey: 'k', site: 's', subpath }), /subpath must be/)
    assert.equal(normalizeOptions({ baseUrl: 'u', apiKey: 'k', site: 's', subpath: '/table/' }).subpath, 'table')
  })

  it('keeps sub-sites apart when they deploy at the same moment from one commit', async () => {
    // Same second, same commit: the same release name for both. The panel also
    // locks the run directory during a move, so one of them has to wait.
    mock = await startMock1Panel({ faults: { moveDelayMs: 300 } })
    const other = join(fixtures, 'other')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'index.html'), '<h1>gantt</h1>\n')
    const busy = { busyDelayMs: 20 }
    const [table, gantt] = await Promise.all([
      deploy(options({ subpath: 'table', now: at(0), verifyUrl: mock.siteUrl, ...busy })),
      deploy(options({ subpath: 'gantt', now: at(0), dir: other, verifyUrl: mock.siteUrl, ...busy })),
    ])
    assert.equal(table.release, gantt.release)
    assert.equal(readFileSync(join(mock.subLinkPath('table'), 'index.html'), 'utf8'), '<h1>hello</h1>\n')
    assert.equal(readFileSync(join(mock.subLinkPath('gantt'), 'index.html'), 'utf8'), '<h1>gantt</h1>\n')
    assert.equal(JSON.parse(readFileSync(join(mock.subLinkPath('gantt'), MARKER), 'utf8')).subpath, 'gantt')
    assert.deepEqual(mock.state.taskErrors, [])
    // Staging directories are gone.
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/index/.releases`)).sort(), ['gantt', 'table'])
  })

  it('waits while the panel is busy, whatever language it answers in', async () => {
    mock = await startMock1Panel({ faults: { moveBusyTimes: 3, busyMessage: '服务错误: 任务运行中' } })
    const result = await deploy(options({ subpath: 'table', now: at(0), busyDelayMs: 5 }))
    assert.equal(mock.state.busyAnswers, 3)
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${result.release}`)
    assert.ok(logs.some(line => line.includes('the panel is busy moving files')))
  })

  it('gives up when the panel stays busy, and leaves the live release alone', async () => {
    mock = await startMock1Panel()
    const first = await deploy(options({ subpath: 'table', now: at(0) }))
    mock.state.faults.moveBusyTimes = Infinity
    await assert.rejects(
      deploy(options({ subpath: 'table', now: at(1), sha: 'bbbbbbb', busyTimeoutMs: 60, busyDelayMs: 10 })),
      /Task is running \(kept asking for 0s; another file task/,
    )
    assert.ok(mock.state.busyAnswers > 1)
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${first.release}`)
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/index/.releases`)), ['table'])
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/.deploy`)), [])
  })

  it('does not keep asking when the panel refuses the move', async () => {
    mock = await startMock1Panel({ faults: { moveBusyTimes: Infinity, busyMessage: 'ErrMovePathFailed' } })
    await assert.rejects(deploy(options({ subpath: 'table', now: at(0), busyDelayMs: 5 })), /ErrMovePathFailed$/)
    assert.equal(mock.state.busyAnswers, 1)
  })

  it('removes staging directories that a killed run left behind', async () => {
    mock = await startMock1Panel()
    const releases = mock.local(`/opt/1panel/www/sites/${mock.site}/index/.releases`)
    const old = `.switch-table-x-${(Date.now() - 2 * 3_600_000).toString(36)}abcd`
    const fresh = `.switch-gantt-x-${Date.now().toString(36)}abcd`
    mkdirSync(join(releases, old), { recursive: true })
    mkdirSync(join(releases, fresh))
    await deploy(options({ subpath: 'table', now: at(0) }))
    assert.deepEqual(readdirSync(releases).sort(), [fresh, 'table'])
  })

  it('treats a lost response to the move as done when the link was moved', async () => {
    mock = await startMock1Panel({ faults: { dropMoveResponse: true, moveDelayMs: 1 } })
    const result = await deploy(options({ subpath: 'table', now: at(0), busyDelayMs: 5 }))
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${result.release}`)
    assert.equal(mock.state.moves.length, 1)
  })

  it('reports a move that failed on the server and leaves the live release alone', async () => {
    mock = await startMock1Panel()
    const first = await deploy(options({ subpath: 'table', now: at(0) }))
    mock.state.faults.failMove = true
    await assert.rejects(
      deploy(options({ subpath: 'table', now: at(1), sha: 'bbbbbbb', moveTimeoutMs: 150 })),
      /did not move .* within 0s; `mv` probably failed/,
    )
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${first.release}`)
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/index/.releases`)), ['table'])
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/.deploy`)), [])
  })

  it('refuses a whole-site deploy or rollback on a website with sub-sites', async () => {
    mock = await startMock1Panel()
    await deploy(options({ subpath: 'table', now: at(0) }))
    await assert.rejects(deploy(options({ now: at(1) })), /serves sub-sites .* Pass subpath/)
    await assert.rejects(rollback(options()), /serves sub-sites/)
    assert.equal(mock.state.website.siteDir, '/')
    assert.equal(mock.state.reloads, 0)
  })

  it('does not roll back to a release that was never completed', async () => {
    mock = await startMock1Panel()
    const a = await deploy(options({ subpath: 'table', now: at(0) }))
    const b = await deploy(options({ subpath: 'table', now: at(1), sha: 'bbbbbbb' }))
    rmSync(join(mock.subReleasePath('table', a.release), MARKER))
    await assert.rejects(rollback(options({ subpath: 'table' })), /is incomplete \(no ~deploy\.json\), not switching/)
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${b.release}`)
  })

  it('only strips the subpath from the path of the verify URL', () => {
    const base = { baseUrl: 'u', apiKey: 'k', site: 's', subpath: 'docs' }
    assert.equal(normalizeOptions({ ...base, verifyUrl: 'http://docs' }).verifyUrl, 'http://docs')
    assert.equal(normalizeOptions({ ...base, verifyUrl: 'https://x.test/a/docs/' }).verifyUrl, 'https://x.test/a')
    assert.equal(normalizeOptions({ ...base, verifyUrl: 'https://x.test/xdocs' }).verifyUrl, 'https://x.test/xdocs')
    assert.throws(() => normalizeOptions({ ...base, verifyUrl: 'x.test/docs' }), /not a URL/)
  })

  it('accepts a verify URL that already ends with the subpath', async () => {
    mock = await startMock1Panel()
    await deploy(options({ subpath: 'table', now: at(0), verifyUrl: `${mock.siteUrl}/table/` }))
    assert.ok(logs.some(line => line.includes(`verified: ${mock.siteUrl}/table/${MARKER}`)))
  })

  it('works under a run directory other than /', async () => {
    mock = await startMock1Panel()
    mkdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/index/public`))
    mock.state.website.siteDir = '/public'
    const result = await deploy(options({ subpath: 'table', now: at(0), verifyUrl: mock.siteUrl }))
    const link = mock.local(`/opt/1panel/www/sites/${mock.site}/index/public/table`)
    assert.equal(readlinkSync(link), `.releases/table/${result.release}`)
    assert.equal(mock.state.website.siteDir, '/public')
    assert.deepEqual((await list(options({ subpath: 'table' }))).releases, [result.release])
  })

  it('redeploys over a dangling link', async () => {
    mock = await startMock1Panel()
    const a = await deploy(options({ subpath: 'table', now: at(0) }))
    rmSync(mock.subReleasePath('table', a.release), { recursive: true })
    const b = await deploy(options({ subpath: 'table', now: at(1), sha: 'bbbbbbb' }))
    assert.equal(b.previous, null)
    assert.equal(readlinkSync(mock.subLinkPath('table')), `.releases/table/${b.release}`)
  })

  it('stops before switching when the panel does not keep the symlink', async () => {
    mock = await startMock1Panel({ faults: { flattenSymlinks: true } })
    await assert.rejects(deploy(options({ subpath: 'table', now: at(0) })), /extracted the symlink table as a directory/)
    assert.ok(!existsSync(mock.subLinkPath('table')))
    assert.deepEqual(mock.state.moves, [])
    assert.deepEqual(readdirSync(mock.local(`/opt/1panel/www/sites/${mock.site}/index/.releases`)), ['table'])
  })
})
