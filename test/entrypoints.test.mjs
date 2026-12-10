// The CLI and the Action entry, run as child processes the way CI runs them.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { startMock1Panel } from './mock-1panel.mjs'

const run = promisify(execFile)
const CLI = new URL('../src/cli.mjs', import.meta.url).pathname
const ACTION = new URL('../src/action.mjs', import.meta.url).pathname

let work
before(() => {
  work = mkdtempSync(join(tmpdir(), 'deploy-1panel-entry-'))
  mkdirSync(join(work, 'dist'))
  writeFileSync(join(work, 'dist', 'index.html'), '<h1>entry</h1>\n')
})
after(() => rmSync(work, { recursive: true, force: true }))

let mock
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

// A clean environment: nothing from the CI running these tests leaks in.
function baseEnv(extra = {}) {
  return { PATH: process.env.PATH, HOME: process.env.HOME, ...extra }
}

function parseOutputs(file) {
  const outputs = {}
  const lines = readFileSync(file, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([\w-]+)<<(\S+)$/)
    if (!m)
      continue
    const value = []
    for (i++; lines[i] !== m[2]; i++)
      value.push(lines[i])
    outputs[m[1]] = value.join('\n')
  }
  return outputs
}

describe('cli', () => {
  it('deploys, lists and rolls back with ONEPANEL_* variables', async () => {
    mock = await startMock1Panel()
    const summary = join(work, 'summary.md')
    writeFileSync(summary, '')
    const env = baseEnv({
      ONEPANEL_BASE_URL: mock.url,
      ONEPANEL_API_KEY: mock.apiKey,
      ONEPANEL_SITE: mock.site,
      ONEPANEL_SIGNATURE: 'hmac-sha256',
      GITHUB_STEP_SUMMARY: summary,
      DEPLOY_TARGET: 'docs',
    })
    const first = await run('node', [CLI, 'deploy', '--dir', 'dist', '--sha', '1111111', '--json'], { cwd: work, env })
    const r1 = JSON.parse(first.stdout).release
    // Second release a second later so the names sort in deploy order.
    await new Promise(r => setTimeout(r, 1100))
    const second = await run('node', [CLI, 'deploy', '--dir', 'dist', '--json'], { cwd: work, env: { ...env, DEPLOY_SHA: '2222222' } })
    const r2 = JSON.parse(second.stdout).release
    assert.match(r2, /-2222222$/)

    const listed = await run('node', [CLI, 'list'], { cwd: work, env })
    assert.match(listed.stdout, new RegExp(`^  ${r1}$`, 'm'))
    assert.match(listed.stdout, new RegExp(`^\\* ${r2}$`, 'm'))

    await run('node', [CLI, 'rollback'], { cwd: work, env })
    assert.equal(mock.state.website.siteDir, `/releases/${r1}`)

    const text = readFileSync(summary, 'utf8')
    assert.match(text, new RegExp(`^- \\*\\*docs\\*\\* \`site.test\`: deployed \`${r1}\`$`, 'm'))
    assert.match(text, new RegExp(`rolled back from \`${r2}\` to \`${r1}\``))
  })

  it('deploys a sub-site with --subpath or ONEPANEL_SUBPATH', async () => {
    mock = await startMock1Panel()
    const env = baseEnv({ ONEPANEL_BASE_URL: mock.url, ONEPANEL_API_KEY: mock.apiKey, ONEPANEL_SITE: mock.site })
    const out = await run('node', [CLI, 'deploy', '--dir', 'dist', '--subpath', 'table', '--sha', '1111111', '--json'], { cwd: work, env })
    const { release } = JSON.parse(out.stdout)
    assert.equal(mock.state.website.siteDir, '/')
    assert.equal(readFileSync(join(mock.subLinkPath('table'), 'index.html'), 'utf8'), '<h1>entry</h1>\n')

    const listed = await run('node', [CLI, 'list'], { cwd: work, env: { ...env, ONEPANEL_SUBPATH: 'table' } })
    assert.match(listed.stdout, /^run directory: \/, sub-site \/table\/$/m)
    assert.match(listed.stdout, new RegExp(`^\\* ${release}$`, 'm'))

    // The action reads the same setting from its input: deploy again, list, roll back.
    const outputs = join(work, 'subpath-outputs')
    const action = async (inputs) => {
      writeFileSync(outputs, '')
      const res = await run('node', [ACTION], { cwd: work, env: { ...env, INPUT_SUBPATH: 'table', GITHUB_OUTPUT: outputs, ...inputs } })
      return { ...parseOutputs(outputs), stdout: res.stdout }
    }
    await new Promise(r => setTimeout(r, 1100))
    const second = await action({ INPUT_DIR: 'dist', INPUT_SHA: '2222222' })
    assert.equal(second['previous-release'], release)
    const listedByAction = await action({ INPUT_COMMAND: 'list' })
    assert.equal(listedByAction.release, second.release)
    assert.match(listedByAction.stdout, /sub-site \/table\//)
    const back = await action({ INPUT_COMMAND: 'rollback' })
    assert.equal(back.release, release)
    assert.equal(mock.state.website.siteDir, '/')
  })

  it('prints usage and fails on an unknown command', async () => {
    await assert.rejects(run('node', [CLI, 'publish'], { env: baseEnv() }), (error) => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /Unknown command "publish"/)
      assert.match(error.stderr, /Usage: deploy-1panel/)
      return true
    })
    const help = await run('node', [CLI, '--help'], { env: baseEnv() })
    assert.match(help.stdout, /ONEPANEL_API_KEY/)
  })

  it('names a missing setting', async () => {
    await assert.rejects(run('node', [CLI, 'list'], { env: baseEnv({ ONEPANEL_BASE_URL: 'http://x' }) }), /API key is not set/)
  })
})

describe('action', () => {
  it('maps inputs, masks the key and writes outputs', async () => {
    mock = await startMock1Panel({ keyId: '9' })
    const output = join(work, 'output.txt')
    writeFileSync(output, '')
    const env = baseEnv({
      'INPUT_COMMAND': 'deploy',
      'INPUT_BASE-URL': mock.url,
      'INPUT_API-KEY': mock.apiKey,
      'INPUT_KEY-ID': '9',
      'INPUT_SITE': mock.site,
      'INPUT_SIGNATURE': 'hmac-sha256',
      'INPUT_VERIFY-URL': mock.siteUrl,
      'INPUT_DIR': 'dist',
      'INPUT_KEEP': '5',
      'INPUT_SHA': 'abcdef0123',
      'INPUT_TO': '',
      'GITHUB_OUTPUT': output,
      'GITHUB_SERVER_URL': 'https://github.com',
      'GITHUB_REPOSITORY': 'o/r',
      'GITHUB_RUN_ID': '77',
    })
    const { stdout } = await run('node', [ACTION], { cwd: work, env })
    assert.match(stdout, new RegExp(`^::add-mask::${mock.apiKey}$`, 'm'))
    const outputs = parseOutputs(output)
    assert.match(outputs.release, /^\d{14}-abcdef0$/)
    assert.equal(outputs['previous-release'], '')
    const marker = JSON.parse(readFileSync(join(mock.releasePath(outputs.release), '~deploy.json'), 'utf8'))
    assert.equal(marker.run, 'https://github.com/o/r/actions/runs/77')
    assert.equal(marker.commit, 'abcdef0123')

    writeFileSync(output, '')
    await run('node', [ACTION], { cwd: work, env: { ...env, INPUT_COMMAND: 'list' } })
    const listed = parseOutputs(output)
    assert.equal(listed.release, outputs.release)
    assert.deepEqual(JSON.parse(listed.releases), [outputs.release])
  })

  it('falls back to ONEPANEL_* for empty inputs', async () => {
    mock = await startMock1Panel()
    const output = join(work, 'output2.txt')
    writeFileSync(output, '')
    await run('node', [ACTION], {
      cwd: work,
      env: baseEnv({
        'INPUT_COMMAND': 'list',
        'INPUT_BASE-URL': '',
        'INPUT_API-KEY': '',
        'ONEPANEL_BASE_URL': mock.url,
        'ONEPANEL_API_KEY': mock.apiKey,
        'ONEPANEL_SITE': mock.site,
        'GITHUB_OUTPUT': output,
      }),
    })
    assert.equal(parseOutputs(output).releases, '[]')
  })

  it('reports failures as a workflow error', async () => {
    mock = await startMock1Panel()
    await assert.rejects(run('node', [ACTION], {
      cwd: work,
      env: baseEnv({ 'INPUT_COMMAND': 'deploy', 'INPUT_BASE-URL': mock.url, 'INPUT_API-KEY': 'wrong', 'INPUT_SITE': mock.site, 'INPUT_DIR': 'dist', 'INPUT_SHA': 'abc' }),
    }), (error) => {
      assert.equal(error.code, 1)
      assert.match(error.stdout, /^::error title=deploy-1panel::.*HTTP 401/m)
      return true
    })
  })
})
