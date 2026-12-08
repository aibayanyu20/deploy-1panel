// A mock of the parts of the 1Panel v2 API that deploy-1panel uses, modelled
// on v2.5.1 and on what real panels did in production:
//
// - auth: 1Panel-Token = md5("1panel" + key + ts), or with
//   `1Panel-Signature-Version: hmac-sha256` HMAC-SHA256(key, "1panel:" + ts);
//   the timestamp must be within 5 minutes; 1Panel-Key-ID, when sent, must match;
// - /files/chunkupload answers every chunk but the last with HTTP 200 and an
//   EMPTY body; the last chunk merges the chunks and drops them, so a retried
//   last chunk fails (its siblings are gone) although the merged file exists;
// - /files/decompress returns at once and works in the background: it extracts
//   into a temp dir and then copies the top-level entries into the target in
//   name order (Go's os.ReadDir), one at a time;
// - archives keep their owners; entries not owned by uid/gid 0 are recorded in
//   state.ownershipErrors;
// - /websites/dir/update rewrites the run directory ("nginx root") and counts
//   reloads.
//
// Panel paths are mapped under a temp directory. GET <url>/site/<path> serves
// the live run directory, like the public website.

import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'

/** Parse a (ustar / GNU / pax) tar buffer into entries. */
export function parseTar(buffer) {
  const entries = []
  let offset = 0
  let longName = null
  let pax = null
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every(b => b === 0))
      break
    const str = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0[\s\S]*$/, '')
    const oct = (start, length) => Number.parseInt(str(start, length).trim() || '0', 8)
    let name = str(0, 100)
    const size = oct(124, 12)
    const typeflag = header[156] === 0 ? '0' : String.fromCharCode(header[156])
    if (str(257, 5) === 'ustar') {
      const prefix = str(345, 155)
      if (prefix)
        name = `${prefix}/${name}`
    }
    const data = buffer.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (typeflag === 'L') {
      longName = data.toString('utf8').replace(/\0[\s\S]*$/, '')
      continue
    }
    if (typeflag === 'x') {
      pax = parsePax(data)
      continue
    }
    if (typeflag === 'g')
      continue
    const entry = {
      name: longName ?? name,
      type: typeflag,
      mode: oct(100, 8),
      uid: oct(108, 8),
      gid: oct(116, 8),
      linkname: str(157, 100),
      data,
    }
    if (pax) {
      if (pax.path)
        entry.name = pax.path
      if (pax.linkpath)
        entry.linkname = pax.linkpath
      if (pax.uid)
        entry.uid = Number(pax.uid)
      if (pax.gid)
        entry.gid = Number(pax.gid)
    }
    longName = null
    pax = null
    entries.push(entry)
  }
  return entries
}

function parsePax(data) {
  const fields = {}
  let rest = data.toString('utf8')
  while (rest.length) {
    const space = rest.indexOf(' ')
    const length = Number.parseInt(rest.slice(0, space), 10)
    if (!length)
      break
    const record = rest.slice(space + 1, length - 1)
    const eq = record.indexOf('=')
    fields[record.slice(0, eq)] = record.slice(eq + 1)
    rest = rest.slice(length)
  }
  return fields
}

function md5(text) {
  return createHash('md5').update(text).digest('hex')
}

export async function startMock1Panel(config = {}) {
  const {
    apiKey = 'test-api-key',
    keyId,
    site = 'site.test',
    alias = 'site-test',
    type = 'static',
    sitePath = `/opt/1panel/www/sites/${site}`,
    // Delay before each top-level entry is copied out of the temp dir.
    copyDelayMs = 5,
    faults = {},
  } = config

  const root = mkdtempSync(join(tmpdir(), 'mock-1panel-'))
  const local = (panelPath) => {
    const clean = normalize(`/${panelPath}`)
    return join(root, 'fs', clean)
  }

  const state = {
    root,
    website: { id: 7, primaryDomain: site, alias, type, sitePath, siteDir: '/' },
    requests: [],
    reloads: 0,
    ownershipErrors: [],
    taskErrors: [],
    chunkResponses: [],
    pendingTasks: new Set(),
    faults: { ...faults },
  }
  // A website as 1Panel creates it: index/ holds the default page.
  mkdirSync(local(`${sitePath}/index`), { recursive: true })
  writeFileSync(local(`${sitePath}/index/index.html`), '<h1>default</h1>\n')

  const chunks = new Map()

  function ok(res, data = null) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 200, message: '', data }))
  }
  function fail(res, message, code = 500, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code, message, data: null }))
  }

  function authorized(req) {
    const token = req.headers['1panel-token']
    const timestamp = req.headers['1panel-timestamp']
    if (!token || !timestamp)
      return false
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
      return false
    if (req.headers['1panel-key-id'] && req.headers['1panel-key-id'] !== keyId)
      return false
    const expected = req.headers['1panel-signature-version'] === 'hmac-sha256'
      ? createHmac('sha256', apiKey).update(`1panel:${timestamp}`).digest('hex')
      : md5(`1panel${apiKey}${timestamp}`)
    return token === expected
  }

  async function decompress(archive, dst) {
    const work = mkdtempSync(join(root, 'decompress-'))
    try {
      const entries = parseTar(gunzipSync(readFileSync(local(archive))))
      for (const entry of entries) {
        const name = entry.name.replace(/^(\.\/)+/, '').replace(/\/+$/, '')
        if (!name || name === '.')
          continue
        if (name.split('/').includes('..') || name.startsWith('/'))
          throw new Error(`unsafe entry ${entry.name}`)
        if (entry.uid !== 0 || entry.gid !== 0)
          state.ownershipErrors.push(`${name} ${entry.uid}:${entry.gid}`)
        const path = join(work, name)
        if (entry.type === '5') {
          mkdirSync(path, { recursive: true })
        }
        else if (entry.type === '0' || entry.type === '7') {
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, entry.data)
          chmodSync(path, entry.mode & 0o777)
        }
        else if (entry.type === '2') {
          mkdirSync(dirname(path), { recursive: true })
          symlinkSync(entry.linkname, path)
        }
      }
      mkdirSync(local(dst), { recursive: true })
      // Go's os.ReadDir returns entries sorted by name.
      for (const name of readdirSync(work).sort()) {
        await sleep(copyDelayMs)
        cpSync(join(work, name), join(local(dst), name), { recursive: true, verbatimSymlinks: true })
      }
    }
    finally {
      rmSync(work, { recursive: true, force: true })
    }
  }

  async function handleApi(req, res, path, body) {
    const json = () => JSON.parse(body.toString('utf8') || '{}')

    if (req.method === 'POST' && path === '/websites/search') {
      const { name = '' } = json()
      const w = state.website
      const items = [w.primaryDomain, w.alias].some(d => d.includes(name))
        ? [{ id: w.id, primaryDomain: w.primaryDomain, alias: w.alias, type: w.type, status: 'Running' }]
        : []
      return ok(res, { total: items.length, items })
    }
    const detail = path.match(/^\/websites\/(\d+)$/)
    if (req.method === 'GET' && detail) {
      if (Number(detail[1]) !== state.website.id)
        return fail(res, 'record not found')
      return ok(res, { ...state.website })
    }
    if (req.method === 'POST' && path === '/websites/dir/update') {
      const { id, siteDir } = json()
      if (id !== state.website.id)
        return fail(res, 'record not found')
      if (!existsSync(local(`${state.website.sitePath}/index${siteDir}`)))
        return fail(res, `${siteDir} does not exist`)
      state.website.siteDir = siteDir
      state.reloads++
      return ok(res)
    }
    if (req.method === 'POST' && path === '/files/check') {
      return ok(res, existsSync(local(json().path)))
    }
    if (req.method === 'POST' && path === '/files/search') {
      const { path: dir } = json()
      if (!existsSync(local(dir)))
        return fail(res, 'file not exist')
      const items = readdirSync(local(dir), { withFileTypes: true })
        .map(d => ({ name: d.name, path: `${dir}/${d.name}`, isDir: d.isDirectory() }))
      return ok(res, { path: dir, name: dir.split('/').pop(), isDir: true, items, itemTotal: items.length })
    }
    if (req.method === 'POST' && path === '/files/del') {
      const { path: target } = json()
      if (!existsSync(local(target)))
        return fail(res, 'file not exist')
      rmSync(local(target), { recursive: true, force: true })
      return ok(res)
    }
    if (req.method === 'POST' && path === '/files/decompress') {
      const { path: archive, dst, type: kind } = json()
      if (kind !== 'tar.gz')
        return fail(res, `unsupported type ${kind}`)
      if (!existsSync(local(archive)))
        return fail(res, 'file not exist')
      const task = decompress(archive, dst)
        .catch(error => state.taskErrors.push(error.message))
        .finally(() => state.pendingTasks.delete(task))
      state.pendingTasks.add(task)
      return ok(res)
    }
    if (req.method === 'POST' && path === '/files/chunkupload') {
      const form = await new Request('http://mock/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData()
      const filename = form.get('filename')
      const dir = form.get('path')
      const index = Number(form.get('chunkIndex'))
      const count = Number(form.get('chunkCount'))
      const chunk = Buffer.from(await form.get('chunk').arrayBuffer())

      if (state.faults.failChunk === index && state.faults.failChunkTimes > 0) {
        state.faults.failChunkTimes--
        return fail(res, 'injected chunk failure', 500, 500)
      }
      const key = `${dir}/${filename}`
      if (!chunks.has(key))
        chunks.set(key, [])
      chunks.get(key)[index] = chunk
      if (index < count - 1) {
        state.chunkResponses.push('empty')
        res.writeHead(200)
        return res.end()
      }
      const parts = chunks.get(key)
      chunks.delete(key)
      for (let i = 0; i < count; i++) {
        if (!parts[i])
          return fail(res, `chunk ${i} of ${filename} is missing`)
      }
      mkdirSync(local(dir), { recursive: true })
      writeFileSync(local(key), Buffer.concat(parts))
      if (state.faults.dropLastChunkResponse) {
        state.faults.dropLastChunkResponse = false
        state.chunkResponses.push('dropped')
        return req.socket.destroy()
      }
      state.chunkResponses.push('json')
      return ok(res)
    }
    return fail(res, `mock has no route ${req.method} ${path}`, 404, 404)
  }

  function servePublic(res, path) {
    if (state.faults.staleSite && path === '/~deploy.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ release: 'stale' }))
    }
    const base = local(`${state.website.sitePath}/index${state.website.siteDir}`)
    let file = join(base, normalize(`/${decodeURIComponent(path)}`))
    if (existsSync(file) && statSync(file).isDirectory())
      file = join(file, 'index.html')
    if (!existsSync(file)) {
      res.writeHead(404)
      return res.end('not found')
    }
    res.writeHead(200, { 'Content-Type': file.endsWith('.json') ? 'application/json' : 'text/html' })
    res.end(readFileSync(file))
  }

  const server = createServer(async (req, res) => {
    const chunksIn = []
    for await (const c of req)
      chunksIn.push(c)
    const body = Buffer.concat(chunksIn)
    const url = new URL(req.url, 'http://mock')
    try {
      if (url.pathname.startsWith('/site/') || url.pathname === '/site')
        return servePublic(res, url.pathname.slice('/site'.length) || '/')
      if (!url.pathname.startsWith('/api/v2/'))
        return fail(res, 'not found', 404, 404)
      const path = url.pathname.slice('/api/v2'.length)
      state.requests.push(`${req.method} ${path}`)
      if (!authorized(req))
        return fail(res, 'API 接口密钥错误', 401, 401)
      await handleApi(req, res, path, body)
    }
    catch (error) {
      fail(res, error.message, 500, 500)
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`

  return {
    url,
    siteUrl: `${url}/site`,
    apiKey,
    keyId,
    site,
    state,
    /** Local path of a panel path. */
    local,
    /** Path of the release directory on the "server". */
    releasePath: release => local(`${sitePath}/index/releases/${release}`),
    async close() {
      await Promise.allSettled([...state.pendingTasks])
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
      rmSync(root, { recursive: true, force: true })
    },
  }
}
