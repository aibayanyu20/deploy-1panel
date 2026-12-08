// Deploy a static site to a website managed by 1Panel (v2) through the panel's
// own API, no SSH.
//
// Every deploy is a new directory `<sitePath>/index/releases/<release>`, so a
// deploy never touches the files being served:
//   1. pack the build output into one tar.gz and upload it in chunks;
//   2. have the panel extract it into the release directory;
//   3. point the website's run directory at it (`/websites/dir/update`
//      rewrites `root` in the nginx config and reloads OpenResty);
//   4. delete the archive and all but the newest `keep` releases.
// Rolling back is step 3 with an older release.

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

// Written last into every release. The panel extracts into a temp dir and then
// copies entries in os.ReadDir order (sorted by name), and `~` sorts after
// every letter and digit, so once this file exists the release is complete.
export const MARKER = '~deploy.json'
export const RELEASES = 'releases'
export const RELEASE_RE = /^\d{14}-[\w.-]+$/
export const SIGNATURES = ['md5', 'hmac-sha256']

const DEFAULTS = {
  signature: 'md5',
  dir: 'dist',
  keep: 5,
  chunkSize: 5 * 1024 * 1024,
  retries: 4,
  retryDelayMs: 1000,
  requestTimeoutMs: 120_000,
  pollIntervalMs: 3000,
  extractTimeoutMs: 10 * 60 * 1000,
  verifyTimeoutMs: 60_000,
}

/**
 * @typedef {object} Options
 * @property {string} baseUrl      panel address, e.g. https://panel.example.com:12345 (with or without /api/v2)
 * @property {string} apiKey       API key from 1Panel → Panel settings → API
 * @property {string} site         the website's primary domain or alias in 1Panel
 * @property {string} [keyId]      id of the API key (header 1Panel-Key-ID)
 * @property {'md5'|'hmac-sha256'} [signature]  md5 works on every v2 panel, hmac-sha256 needs >= v2.5.1
 * @property {string} [verifyUrl]  public site URL; after switching, its ~deploy.json must name the new release
 * @property {string} [dir]        build output to deploy (must contain index.html)
 * @property {number|string} [keep]  releases to keep, >= 2
 * @property {string} [to]         rollback target (default: the release before the live one)
 * @property {string} [sha]        commit being deployed; its first 7 characters name the release
 * @property {string} [runUrl]     CI run that deployed, recorded in ~deploy.json
 * @property {Date} [now]          release timestamp (tests)
 * @property {(...args: any[]) => void} [log]
 * @property {(text: string) => void} [summary]  one line for a job summary
 */

/** @param {Options} raw */
export function normalizeOptions(raw = {}) {
  const opts = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null)
      continue
    opts[key] = typeof value === 'string' ? value.trim() : value
    if (opts[key] === '')
      opts[key] = DEFAULTS[key]
  }
  for (const [key, label] of [['baseUrl', 'base URL'], ['apiKey', 'API key'], ['site', 'site']]) {
    if (!opts[key])
      throw new Error(`The 1Panel ${label} is not set`)
  }
  opts.signature = String(opts.signature).toLowerCase()
  if (!SIGNATURES.includes(opts.signature))
    throw new Error(`signature must be md5 or hmac-sha256, got ${opts.signature}`)
  const keep = typeof opts.keep === 'number' ? opts.keep : Number(opts.keep)
  if (!Number.isInteger(keep) || keep < 2)
    throw new Error('keep must be an integer >= 2, so there is always a release to roll back to')
  opts.keep = keep
  opts.log ??= (...args) => console.log('[1panel]', ...args)
  opts.summary ??= () => {}
  return opts
}

export function createClient(opts) {
  // Accept the address with or without the API prefix.
  const baseURL = `${opts.baseUrl.replace(/\/+$/, '').replace(/\/api\/v2$/, '')}/api/v2`
  const hmac = opts.signature === 'hmac-sha256'

  function authHeaders() {
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const token = hmac
      ? createHmac('sha256', opts.apiKey).update(`1panel:${timestamp}`).digest('hex')
      : createHash('md5').update(`1panel${opts.apiKey}${timestamp}`).digest('hex')
    const headers = {
      '1Panel-Token': token,
      '1Panel-Timestamp': timestamp,
      'Accept-Language': 'en',
    }
    if (hmac)
      headers['1Panel-Signature-Version'] = 'hmac-sha256'
    if (opts.keyId)
      headers['1Panel-Key-ID'] = opts.keyId
    return headers
  }

  // A fresh signature per attempt: the timestamp is part of it.
  async function request(method, path, body) {
    const isForm = body instanceof FormData
    const res = await fetch(`${baseURL}${path}`, {
      method,
      headers: {
        ...authHeaders(),
        ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.requestTimeoutMs),
    })
    const text = await res.text()
    // Some handlers answer success with an empty body, e.g. every chunk of
    // /files/chunkupload but the last.
    if (res.ok && !text.trim())
      return null
    let json
    try {
      json = JSON.parse(text)
    }
    catch {
      throw new Error(`${method} ${path}: HTTP ${res.status}, non-JSON response: ${text.slice(0, 300)}`)
    }
    if (!res.ok || json.code !== 200)
      throw new Error(`${method} ${path}: HTTP ${res.status}, code ${json.code}: ${json.message || text.slice(0, 300)}`)
    return json.data
  }

  return {
    get: path => request('GET', path),
    post: (path, body) => request('POST', path, body),
  }
}

async function withRetry(opts, label, fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    }
    catch (error) {
      if (attempt >= opts.retries)
        throw error
      opts.log(`${label} failed (attempt ${attempt}/${opts.retries}): ${error.message}; retrying`)
      await sleep(opts.retryDelayMs * 2 ** attempt)
    }
  }
}

export async function findWebsite(api, site) {
  const page = await api.post('/websites/search', {
    page: 1,
    pageSize: 100,
    name: site,
    orderBy: 'created_at',
    order: 'null',
    websiteGroupId: 0,
  })
  const match = (page?.items ?? []).find(w => w.primaryDomain === site || w.alias === site)
  if (!match)
    throw new Error(`No website "${site}" in 1Panel; create it there first (type: static)`)
  if (match.type && match.type !== 'static')
    throw new Error(`Website "${site}" is of type ${match.type}, expected static`)
  const detail = await api.get(`/websites/${match.id}`)
  if (!detail?.sitePath)
    throw new Error(`1Panel returned no sitePath for "${site}"`)
  return {
    id: match.id,
    sitePath: detail.sitePath,
    siteDir: detail.siteDir || '/',
  }
}

function releasesDir(website) {
  return `${website.sitePath}/index/${RELEASES}`
}

export function liveRelease(website) {
  const prefix = `/${RELEASES}/`
  return website.siteDir.startsWith(prefix) ? website.siteDir.slice(prefix.length).replace(/\/+$/, '') : null
}

async function fileExists(api, path) {
  return Boolean(await api.post('/files/check', { path }))
}

async function listReleases(api, website) {
  const dir = releasesDir(website)
  if (!await fileExists(api, dir))
    return []
  const info = await api.post('/files/search', {
    path: dir,
    expand: true,
    dir: true,
    showHidden: false,
    page: 1,
    pageSize: 1000,
    sortBy: 'name',
    sortOrder: 'ascending',
  })
  return (info?.items ?? [])
    .filter(item => item.isDir && RELEASE_RE.test(item.name))
    .map(item => item.name)
    .sort()
}

async function switchTo(opts, api, website, release) {
  await api.post('/websites/dir/update', { id: website.id, siteDir: `/${RELEASES}/${release}` })
  opts.log(`website now serves ${RELEASES}/${release}`)
}

async function removePath(opts, api, path, isDir) {
  try {
    await api.post('/files/del', { path, isDir, forceDelete: true })
    return true
  }
  catch (error) {
    opts.log(`could not delete ${path}: ${error.message}`)
    return false
  }
}

function releaseId(opts) {
  const now = (opts.now ?? new Date()).toISOString().replace(/\D/g, '').slice(0, 14)
  let sha = (opts.sha || '').slice(0, 7)
  if (!sha) {
    try {
      sha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    }
    catch {
      throw new Error('No commit to name the release after: pass sha (or DEPLOY_SHA / GITHUB_SHA), or run inside a git checkout')
    }
  }
  return `${now}-${sha.replace(/[^\w.-]/g, '-')}`
}

function pack(opts, dir, release, workDir) {
  const markerDir = join(workDir, 'marker')
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, MARKER), `${JSON.stringify({
    release,
    commit: opts.sha || null,
    run: opts.runUrl || null,
    deployedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  const archive = join(workDir, `${release}.tar.gz`)
  // The panel keeps the archive's owners, and the build machine's uid (1001 on
  // GitHub runners) means nothing on the server: store everything as root,
  // like the rest of the site directory.
  const gnu = execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('GNU tar')
  const owner = gnu
    ? ['--owner=0', '--group=0', '--numeric-owner']
    : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
  // COPYFILE_DISABLE keeps macOS bsdtar from adding `._*` metadata files.
  execFileSync('tar', ['-czf', archive, ...owner, '-C', dir, '.', '-C', markerDir, MARKER], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  return archive
}

async function uploadInChunks(opts, api, file, remoteDir) {
  const name = basename(file)
  const size = statSync(file).size
  const count = Math.max(1, Math.ceil(size / opts.chunkSize))
  opts.log(`uploading ${name} (${(size / 1024 / 1024).toFixed(1)} MiB, ${count} chunk${count > 1 ? 's' : ''})`)
  const fd = openSync(file, 'r')
  try {
    for (let index = 0; index < count; index++) {
      const length = Math.min(opts.chunkSize, size - index * opts.chunkSize)
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, index * opts.chunkSize)
      const send = () => withRetry(opts, `chunk ${index + 1}/${count}`, () => {
        const form = new FormData()
        form.append('filename', name)
        form.append('path', remoteDir)
        form.append('chunkIndex', String(index))
        form.append('chunkCount', String(count))
        form.append('chunk', new Blob([buffer]), name)
        return api.post('/files/chunkupload', form)
      })
      if (index < count - 1) {
        await send()
        continue
      }
      // The last chunk makes the panel merge and drop its temp dir, so if only
      // the response to it was lost, a retry fails although the file is there.
      try {
        await send()
      }
      catch (error) {
        if (!await fileExists(api, `${remoteDir}/${name}`))
          throw error
        opts.log('the last chunk reported an error, but the merged archive is on the server')
      }
    }
  }
  finally {
    closeSync(fd)
  }
  return `${remoteDir}/${name}`
}

async function waitForFile(opts, api, path) {
  const deadline = Date.now() + opts.extractTimeoutMs
  // Small sites are extracted in well under a second; back off to the full
  // interval for large ones.
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    if (await withRetry(opts, 'check', () => fileExists(api, path)))
      return
    await sleep(Math.min(opts.pollIntervalMs, 250 * 2 ** attempt))
  }
  throw new Error(`Timed out waiting for ${path}; check the task log in 1Panel`)
}

async function verifyPublic(opts, release) {
  if (!opts.verifyUrl)
    return
  const target = `${opts.verifyUrl.replace(/\/+$/, '')}/${MARKER}?t=${Date.now()}`
  const deadline = Date.now() + opts.verifyTimeoutMs
  let last = ''
  while (Date.now() < deadline) {
    try {
      const res = await fetch(target, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15_000) })
      if (res.ok) {
        const body = await res.json()
        if (body.release === release) {
          opts.log(`verified: ${target} reports ${release}`)
          return
        }
        last = `serves release ${body.release}`
      }
      else {
        last = `HTTP ${res.status}`
      }
    }
    catch (error) {
      last = error.message
    }
    await sleep(opts.pollIntervalMs)
  }
  throw new Error(`${target} did not report ${release} within ${Math.round(opts.verifyTimeoutMs / 1000)}s (${last})`)
}

async function connect(raw) {
  const opts = normalizeOptions(raw)
  const api = createClient(opts)
  const website = await findWebsite(api, opts.site)
  opts.log(`website #${website.id} at ${website.sitePath}, run directory ${website.siteDir}`)
  return { opts, api, website }
}

/**
 * Upload `dir` as a new release, switch the website to it, prune old releases.
 * @param {Options} options
 * @returns {Promise<{ release: string, previous: string | null, removed: string[] }>}
 */
export async function deploy(options) {
  const { opts, api, website } = await connect(options)
  const source = resolve(opts.dir)
  if (!existsSync(join(source, 'index.html')))
    throw new Error(`${source} has no index.html; build the site first`)

  const previous = liveRelease(website)
  const release = releaseId(opts)
  const workDir = mkdtempSync(join(tmpdir(), 'deploy-1panel-'))
  const uploadDir = `${website.sitePath}/.deploy`
  const target = `${releasesDir(website)}/${release}`
  opts.log(`release ${release} → ${target}`)

  try {
    if (await fileExists(api, target))
      throw new Error(`${target} already exists; deploy again with another commit or a second later`)
    const archive = pack(opts, source, release, workDir)
    const remoteArchive = await uploadInChunks(opts, api, archive, uploadDir)

    await api.post('/files/decompress', { path: remoteArchive, dst: target, type: 'tar.gz' })
    opts.log('extracting on the server…')
    await waitForFile(opts, api, `${target}/${MARKER}`)
    if (!await fileExists(api, `${target}/index.html`))
      throw new Error(`${target}/index.html is missing after extraction`)

    await switchTo(opts, api, website, release)
    await removePath(opts, api, remoteArchive, false)
    await verifyPublic(opts, release)
  }
  finally {
    rmSync(workDir, { recursive: true, force: true })
  }

  const releases = await listReleases(api, website)
  const stale = releases.slice(0, Math.max(0, releases.length - opts.keep)).filter(r => r !== release)
  const removed = []
  for (const old of stale) {
    opts.log(`removing old release ${old}`)
    if (await removePath(opts, api, `${releasesDir(website)}/${old}`, true))
      removed.push(old)
  }
  opts.summary(`deployed \`${release}\`${removed.length ? `, removed ${removed.length} old release${removed.length > 1 ? 's' : ''}` : ''}`)
  return { release, previous, removed }
}

/**
 * Serve an earlier release again; without `to`, the one before the live release.
 * @param {Options} options
 * @returns {Promise<{ release: string, previous: string | null, changed: boolean }>}
 */
export async function rollback(options) {
  const { opts, api, website } = await connect(options)
  const releases = await listReleases(api, website)
  const live = liveRelease(website)
  let target = opts.to
  if (!target) {
    const index = releases.indexOf(live)
    target = index > 0 ? releases[index - 1] : undefined
    if (!target)
      throw new Error(`No release before ${live ?? 'the live one'}; available: ${releases.join(', ') || 'none'}`)
  }
  if (!releases.includes(target))
    throw new Error(`Release ${target} not found; available: ${releases.join(', ') || 'none'}`)
  if (target === live) {
    opts.log(`${target} is already live`)
    return { release: target, previous: live, changed: false }
  }
  await switchTo(opts, api, website, target)
  await verifyPublic(opts, target)
  opts.summary(`rolled back from \`${live ?? website.siteDir}\` to \`${target}\``)
  return { release: target, previous: live, changed: true }
}

/**
 * @param {Options} options
 * @returns {Promise<{ siteDir: string, live: string | null, releases: string[] }>}
 */
export async function list(options) {
  const { api, website } = await connect(options)
  return {
    siteDir: website.siteDir,
    live: liveRelease(website),
    releases: await listReleases(api, website),
  }
}
