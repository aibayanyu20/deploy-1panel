// Deploy a static site to a website managed by 1Panel (v2) through the panel's
// own API, no SSH.
//
// Every deploy is a new directory `<sitePath>/index/releases/<release>`, so a
// deploy never touches the files being served:
//   1. pack the build output into one tar.gz and upload it in chunks;
//   2. have the panel extract it into the release directory;
//   3. point the website's run directory at it (`/websites/dir/update`
//      rewrites `root` in the nginx config and reloads OpenResty);
//   4. delete all but the newest `keep` releases (the archive goes right after extraction).
// Rolling back is step 3 with an older release.
//
// With `subpath`, several sites share one website (docs.example.com/table/,
// docs.example.com/gantt/ ...) and each is deployed on its own. The website's
// run directory stays where it is; the releases of a sub-site live in
// `<run dir>/.releases/<subpath>/<release>` and `<run dir>/<subpath>` is a
// relative symlink to the live one. Step 3 then replaces that symlink:
// the panel cannot create a relative link through its API, so the link is
// shipped in a tiny archive, extracted into a staging directory and moved into
// place with `/files/move` (`mv -f`). The staging directory is inside the run
// directory, so both ends are on one filesystem and the move is one rename(2).

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

// Written last into every release. The panel extracts into a temp dir and then
// copies entries in os.ReadDir order (sorted by name), and `~` sorts after
// every letter and digit, so once this file exists the release is complete.
export const MARKER = '~deploy.json'
export const RELEASES = 'releases'
// Sub-site releases are kept in a dot directory, so one `location ~ /\.` rule
// in the website's nginx config keeps old releases from being served directly.
export const SUB_RELEASES = '.releases'
// Written last into the archive that carries a sub-site's symlink.
export const SWITCH_MARKER = '~switch'
export const SUBPATH_RE = /^[a-z0-9][\w-]*$/i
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
  moveTimeoutMs: 60_000,
  // The panel takes a lock per moved path; sub-sites of one website share the
  // run directory. How long to keep asking, and how often.
  busyTimeoutMs: 60_000,
  busyDelayMs: 1000,
}

/**
 * @typedef {object} Options
 * @property {string} baseUrl      panel address, e.g. https://panel.example.com:12345 (with or without /api/v2)
 * @property {string} apiKey       API key from 1Panel → Panel settings → API
 * @property {string} site         the website's primary domain or alias in 1Panel
 * @property {string} [keyId]      id of the API key (header 1Panel-Key-ID)
 * @property {'md5'|'hmac-sha256'} [signature]  md5 works on every v2 panel, hmac-sha256 needs >= v2.5.1
 * @property {string} [verifyUrl]  public site URL; after switching, its ~deploy.json must name the new release
 * @property {string} [subpath]    deploy a sub-site served at /<subpath>/ of the website, leaving its other sub-sites alone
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
  if (opts.subpath !== undefined) {
    opts.subpath = String(opts.subpath).replace(/^\/+|\/+$/g, '')
    if (!SUBPATH_RE.test(opts.subpath) || opts.subpath === RELEASES)
      throw new Error(`subpath must be one path segment of letters, digits, "-" or "_" (and not "${RELEASES}"), got "${opts.subpath}"`)
  }
  if (opts.subpath && opts.verifyUrl) {
    // The address of the website is expected; tolerate the address of the sub-site.
    let url
    try {
      url = new URL(String(opts.verifyUrl))
    }
    catch {
      throw new Error(`verify URL is not a URL: ${opts.verifyUrl}`)
    }
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments.at(-1) === opts.subpath) {
      url.pathname = `/${segments.slice(0, -1).join('/')}`
      opts.verifyUrl = url.href
    }
  }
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

// ---------- sub-sites ----------

/** The directory nginx serves: `<sitePath>/index` plus the website's run directory. */
function runDir(website) {
  const dir = website.siteDir.replace(/^\/+|\/+$/g, '')
  return dir ? `${website.sitePath}/index/${dir}` : `${website.sitePath}/index`
}

function subReleasesDir(website, subpath) {
  return `${runDir(website)}/${SUB_RELEASES}/${subpath}`
}

function assertSubpathHost(website, subpath) {
  if (liveRelease(website)) {
    throw new Error(
      `Website run directory is ${website.siteDir}, a release of a whole-site deploy. `
      + `Sub-sites need a fixed run directory: set it back (e.g. to /) in 1Panel before deploying "${subpath}"`,
    )
  }
}

async function searchDir(api, path) {
  const info = await api.post('/files/search', {
    path,
    expand: true,
    showHidden: true,
    page: 1,
    pageSize: 1000,
    sortBy: 'name',
    sortOrder: 'ascending',
  })
  return info?.items ?? []
}

/** The marker behind a sub-site's symlink; null if it serves no complete release. */
async function readSubMarker(opts, api, website, subpath) {
  const marker = `${runDir(website)}/${subpath}/${MARKER}`
  return withRetry(opts, 'read marker', async () => {
    if (!await fileExists(api, marker))
      return null
    let file
    try {
      file = await api.post('/files/content', { path: marker })
    }
    catch (error) {
      // The link was replaced between the two calls: look again.
      if (!await fileExists(api, marker))
        return null
      throw error
    }
    try {
      const json = JSON.parse(file?.content ?? '')
      return json && typeof json === 'object' ? json : null
    }
    catch {
      return null
    }
  })
}

/** The release a sub-site serves; null if it serves none. */
async function liveSubRelease(opts, api, website, subpath) {
  return (await readSubMarker(opts, api, website, subpath))?.release ?? null
}

/** `<run dir>/<subpath>` may be missing or a symlink; anything else is someone's data. */
async function assertLinkFree(api, website, subpath) {
  const existing = (await searchDir(api, runDir(website))).find(item => item.name === subpath)
  if (existing && existing.isSymlink !== true)
    throw new Error(`${runDir(website)}/${subpath} exists and is not a symlink; move it away in 1Panel first, this deploy does not overwrite it`)
}

/** A website that serves sub-sites must not have its run directory switched to a whole-site release. */
async function assertNoSubSites(api, website) {
  if (await fileExists(api, `${runDir(website)}/${SUB_RELEASES}`)) {
    throw new Error(
      `This website serves sub-sites (${runDir(website)}/${SUB_RELEASES} exists). `
      + 'Pass subpath to work on one of them; a whole-site deploy would take all of them offline',
    )
  }
}

function tarOwnerFlags() {
  // The panel keeps the archive's owners, and the build machine's uid (1001 on
  // GitHub runners) means nothing on the server: store everything as root,
  // like the rest of the site directory.
  const gnu = execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('GNU tar')
  return gnu
    ? ['--owner=0', '--group=0', '--numeric-owner']
    : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
}

// Answers of /files/move that asking again cannot change (the panel's error
// keys and their English texts). Anything else is taken for "busy": the text
// of that answer depends on the language the panel happens to be set to.
const MOVE_REFUSED_RE = /ErrPathNotFound|ErrFileNotFound|ErrMovePathFailed|ErrPathNotDelete|ErrFileIsExist|not (?:found|exist)|no such file|does not exist|cannot be (?:moved|deleted)|HTTP 40[134]/i

/**
 * Point `<run dir>/<subpath>` at a release of that sub-site.
 *
 * The link has to be relative: OpenResty runs in a container that mounts the
 * websites directory at another path, so an absolute target would dangle there.
 * The archive also carries an empty `.releases/<subpath>/<release>/`, which
 * makes the link resolve inside the staging directory too; the panel refuses
 * to move a path that does not exist, and it follows links to find out.
 */
async function switchSubTo(opts, api, website, release) {
  const { subpath } = opts
  const base = runDir(website)
  const link = `${base}/${subpath}`
  await assertLinkFree(api, website, subpath)
  const before = await liveSubRelease(opts, api, website, subpath)

  const tag = `${subpath}-${release}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const workDir = mkdtempSync(join(tmpdir(), 'deploy-1panel-switch-'))
  const uploadDir = `${website.sitePath}/.deploy`
  // Next to the releases, hence on the filesystem of the link it replaces:
  // across filesystems `mv` copies and deletes, which is not atomic (and
  // BusyBox refuses to replace a link to a directory that way).
  const staging = `${base}/${SUB_RELEASES}/.switch-${tag}`
  const staged = `${staging}/${subpath}`
  let remoteArchive
  try {
    const tree = join(workDir, 'tree')
    const markerDir = join(workDir, 'marker')
    mkdirSync(join(tree, SUB_RELEASES, subpath, release), { recursive: true })
    mkdirSync(markerDir)
    symlinkSync(`${SUB_RELEASES}/${subpath}/${release}`, join(tree, subpath))
    writeFileSync(join(markerDir, SWITCH_MARKER), `${release}\n`)
    const archive = join(workDir, `switch-${tag}.tar.gz`)
    // The marker goes last into the archive as well, for panels that extract straight into the target.
    execFileSync('tar', ['-czf', archive, ...tarOwnerFlags(), '-C', tree, '.', '-C', markerDir, SWITCH_MARKER], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    remoteArchive = await uploadInChunks(opts, api, archive, uploadDir, { quiet: true })
    await api.post('/files/decompress', { path: remoteArchive, dst: staging, type: 'tar.gz' })
    await waitForFile(opts, api, `${staging}/${SWITCH_MARKER}`)

    const entry = (await searchDir(api, staging)).find(item => item.name === subpath)
    if (!entry)
      throw new Error(`${staged} is missing after extraction`)
    if (entry.isSymlink !== true)
      throw new Error(`The panel extracted the symlink ${subpath} as a ${entry.isDir ? 'directory' : 'file'}; sub-sites need it kept as a link`)

    // cut + cover runs `mv -f` on the server: a rename(2), which replaces the old link in one step.
    await moveIntoPlace(opts, api, staged, base, subpath)
    await waitForGone(opts, api, staged)

    const marker = await readSubMarker(opts, api, website, subpath)
    if (marker?.release !== release || (marker.subpath ?? subpath) !== subpath) {
      // `mv` into a link to a directory instead of onto it leaves the new link inside the old release.
      const stray = before ? `${subReleasesDir(website, subpath)}/${before}/${subpath}` : null
      let hint = 'check the file and task log in 1Panel'
      if (stray && (await searchDir(api, `${subReleasesDir(website, subpath)}/${before}`).catch(() => [])).some(i => i.name === subpath && i.isSymlink === true)) {
        await removePath(opts, api, stray, false)
        hint = 'the panel moved the new link into the old release instead of replacing the old link (removed again); this panel or its `mv` is not supported'
      }
      const serves = marker ? `${marker.subpath ? `/${marker.subpath}/ ` : ''}${marker.release}` : 'no release'
      throw new Error(`${link} serves ${serves} after the switch, expected ${release}; ${hint}`)
    }
    opts.log(`/${subpath}/ now serves ${SUB_RELEASES}/${subpath}/${release}`)
    await removeStaleStaging(opts, api, `${base}/${SUB_RELEASES}`)
  }
  finally {
    rmSync(workDir, { recursive: true, force: true })
    if (remoteArchive)
      await removePath(opts, api, remoteArchive, false)
    if (await fileExists(api, staging).catch(() => false))
      await removePath(opts, api, staging, true)
  }
}

/**
 * `/files/move`, which since 1Panel v2.3 holds a lock on the paths involved
 * while it runs: two sub-sites switching at once share the run directory, and
 * the second one is turned away ("Task is running"). Wait and ask again.
 */
async function moveIntoPlace(opts, api, source, dir, name) {
  const deadline = Date.now() + opts.busyTimeoutMs
  for (let attempt = 1; ; attempt++) {
    try {
      await api.post('/files/move', { type: 'cut', oldPaths: [source], newPath: dir, name, cover: true })
      return
    }
    catch (error) {
      // The response got lost but the panel did move it: nothing left to do.
      // (The caller reads the marker afterwards, so a wrong guess is caught.)
      if (!await fileExists(api, source).catch(() => true))
        return
      if (MOVE_REFUSED_RE.test(error.message))
        throw error
      if (Date.now() + opts.busyDelayMs > deadline) {
        error.message = `${error.message} (kept asking for ${Math.round(opts.busyTimeoutMs / 1000)}s; another file task in 1Panel holds ${dir})`
        throw error
      }
      if (attempt === 1)
        opts.log(`the panel is busy moving files in ${dir}; waiting (${error.message})`)
      await sleep(opts.busyDelayMs)
    }
  }
}

/** Staging directories of runs that were killed before they could clean up (older than an hour). */
async function removeStaleStaging(opts, api, dir) {
  try {
    for (const item of await searchDir(api, dir)) {
      const stamp = item.name.match(/^\.switch-.*-([0-9a-z]+)[0-9a-z]{4}$/)?.[1]
      const created = stamp ? Number.parseInt(stamp, 36) : Number.NaN
      if (created > 1e12 && Date.now() - created > 3_600_000)
        await removePath(opts, api, `${dir}/${item.name}`, true)
    }
  }
  catch {
    // Housekeeping only.
  }
}

async function waitForGone(opts, api, path) {
  const deadline = Date.now() + opts.moveTimeoutMs
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    if (!await withRetry(opts, 'check', () => fileExists(api, path)))
      return
    await sleep(Math.min(opts.pollIntervalMs, 250 * 2 ** attempt))
  }
  // The panel answers before it runs `mv`, so a failure only shows in its task log.
  throw new Error(`The panel did not move ${path} within ${Math.round(opts.moveTimeoutMs / 1000)}s; \`mv\` probably failed on the server, see the task log in 1Panel. The live release was not changed`)
}

// ---------- whole-site releases ----------

export function liveRelease(website) {
  const prefix = `/${RELEASES}/`
  return website.siteDir.startsWith(prefix) ? website.siteDir.slice(prefix.length).replace(/\/+$/, '') : null
}

async function fileExists(api, path) {
  return Boolean(await api.post('/files/check', { path }))
}

async function listReleases(api, website, subpath) {
  const dir = subpath ? subReleasesDir(website, subpath) : releasesDir(website)
  if (!await fileExists(api, dir))
    return []
  const info = await api.post('/files/search', {
    path: dir,
    expand: true,
    dir: true,
    showHidden: true,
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
    ...(opts.subpath ? { subpath: opts.subpath } : {}),
    commit: opts.sha || null,
    run: opts.runUrl || null,
    deployedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  // Sub-sites deployed in the same second from one commit share the release name, not the archive.
  const archive = join(workDir, `${opts.subpath ? `${opts.subpath}-` : ''}${release}.tar.gz`)
  const owner = tarOwnerFlags()
  // COPYFILE_DISABLE keeps macOS bsdtar from adding `._*` metadata files.
  execFileSync('tar', ['-czf', archive, ...owner, '-C', dir, '.', '-C', markerDir, MARKER], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  return archive
}

async function uploadInChunks(opts, api, file, remoteDir, { quiet = false } = {}) {
  const name = basename(file)
  const size = statSync(file).size
  const count = Math.max(1, Math.ceil(size / opts.chunkSize))
  if (!quiet)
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
  const target = `${opts.verifyUrl.replace(/\/+$/, '')}${opts.subpath ? `/${opts.subpath}` : ''}/${MARKER}?t=${Date.now()}`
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
 * The panel copies the extracted entries in byte order of their names, so
 * names that sort after the marker (`~~x`, or any non-ASCII name) are copied
 * after it appeared. For those, also wait until the panel has removed its
 * temporary `.decompress-*` directory next to the release.
 */
async function waitForLateEntries(opts, api, source, releases, leftovers) {
  const late = readdirSync(source).filter(name => Buffer.compare(Buffer.from(name), Buffer.from(MARKER)) > 0)
  if (!late.length)
    return
  opts.log(`${late.length} top-level entr${late.length > 1 ? 'ies sort' : 'y sorts'} after ${MARKER} (${late.slice(0, 3).join(', ')}); waiting for the panel to finish copying`)
  const deadline = Date.now() + opts.extractTimeoutMs
  while (Date.now() < deadline) {
    const pending = (await withRetry(opts, 'check', () => searchDir(api, releases))).some(item => item.name.startsWith('.decompress-') && !leftovers.has(item.name))
    if (!pending)
      return
    await sleep(opts.pollIntervalMs)
  }
  throw new Error(`Timed out waiting for the panel to finish copying into ${releases}; check the task log in 1Panel`)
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

  const { subpath } = opts
  if (subpath) {
    assertSubpathHost(website, subpath)
    // Before uploading anything: a blocked link would otherwise leave a release behind on every run.
    await assertLinkFree(api, website, subpath)
  }
  else if (!liveRelease(website)) {
    await assertNoSubSites(api, website)
  }
  const releases = subpath ? subReleasesDir(website, subpath) : releasesDir(website)
  const previous = subpath ? await liveSubRelease(opts, api, website, subpath) : liveRelease(website)
  const release = releaseId(opts)
  const workDir = mkdtempSync(join(tmpdir(), 'deploy-1panel-'))
  const uploadDir = `${website.sitePath}/.deploy`
  const target = `${releases}/${release}`
  opts.log(`release ${release} → ${target}`)

  let remoteArchive
  try {
    if (await fileExists(api, target))
      throw new Error(`${target} already exists; deploy again with another commit or a second later`)
    const archive = pack(opts, source, release, workDir)
    remoteArchive = await uploadInChunks(opts, api, archive, uploadDir)

    // Temp directories a crashed extraction left behind; not ours to wait for.
    const leftovers = new Set((await fileExists(api, releases) ? await searchDir(api, releases) : [])
      .map(item => item.name).filter(name => name.startsWith('.decompress-')))
    await api.post('/files/decompress', { path: remoteArchive, dst: target, type: 'tar.gz' })
    opts.log('extracting on the server…')
    await waitForFile(opts, api, `${target}/${MARKER}`)
    await waitForLateEntries(opts, api, source, releases, leftovers)
    if (!await fileExists(api, `${target}/index.html`))
      throw new Error(`${target}/index.html is missing after extraction`)

    await removePath(opts, api, remoteArchive, false)
    remoteArchive = undefined
    if (subpath)
      await switchSubTo(opts, api, website, release)
    else
      await switchTo(opts, api, website, release)
    await verifyPublic(opts, release)
  }
  finally {
    rmSync(workDir, { recursive: true, force: true })
    if (remoteArchive)
      await removePath(opts, api, remoteArchive, false)
  }

  const all = await listReleases(api, website, subpath)
  const stale = all.slice(0, Math.max(0, all.length - opts.keep)).filter(r => r !== release)
  const removed = []
  for (const old of stale) {
    opts.log(`removing old release ${old}`)
    if (await removePath(opts, api, `${releases}/${old}`, true))
      removed.push(old)
  }
  opts.summary(`deployed ${subpath ? `\`/${subpath}/\` ` : ''}\`${release}\`${removed.length ? `, removed ${removed.length} old release${removed.length > 1 ? 's' : ''}` : ''}`)
  return { release, previous, removed }
}

/**
 * Serve an earlier release again; without `to`, the one before the live release.
 * @param {Options} options
 * @returns {Promise<{ release: string, previous: string | null, changed: boolean }>}
 */
export async function rollback(options) {
  const { opts, api, website } = await connect(options)
  const { subpath } = opts
  if (subpath)
    assertSubpathHost(website, subpath)
  else if (!liveRelease(website))
    await assertNoSubSites(api, website)
  const releases = await listReleases(api, website, subpath)
  const live = subpath ? await liveSubRelease(opts, api, website, subpath) : liveRelease(website)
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
  // A deploy that died while extracting leaves a directory without the marker.
  const dir = subpath ? subReleasesDir(website, subpath) : releasesDir(website)
  if (!await fileExists(api, `${dir}/${target}/${MARKER}`))
    throw new Error(`Release ${target} is incomplete (no ${MARKER}), not switching to it; pick another with \`to\``)
  if (subpath)
    await switchSubTo(opts, api, website, target)
  else
    await switchTo(opts, api, website, target)
  await verifyPublic(opts, target)
  opts.summary(`rolled back ${subpath ? `\`/${subpath}/\` ` : ''}from \`${live ?? website.siteDir}\` to \`${target}\``)
  return { release: target, previous: live, changed: true }
}

/**
 * @param {Options} options
 * @returns {Promise<{ siteDir: string, subpath?: string, live: string | null, releases: string[] }>}
 */
export async function list(options) {
  const { opts, api, website } = await connect(options)
  const { subpath } = opts
  return {
    siteDir: website.siteDir,
    ...(subpath ? { subpath } : {}),
    live: subpath ? await liveSubRelease(opts, api, website, subpath) : liveRelease(website),
    releases: await listReleases(api, website, subpath),
  }
}
