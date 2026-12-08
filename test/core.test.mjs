import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
