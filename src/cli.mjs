#!/usr/bin/env node
// deploy-1panel <deploy|rollback|list> [options]
//
// Every setting can come from the environment (ONEPANEL_*), which is how CI
// passes secrets; flags override it. The API key is read from the environment
// only, so it never lands in shell history or process listings.

import { readFileSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { deploy, list, rollback } from './core.mjs'
import { compact, optionsFromEnv, summaryWriter } from './env.mjs'

const USAGE = `Usage: deploy-1panel <deploy|rollback|list> [options]

Commands:
  deploy     upload --dir as a new release and switch the website to it
  rollback   serve an earlier release again (default: the one before the live one)
  list       show the releases on the server, * marks the live one

Options:                                   environment variable
  --base-url <url>    panel address          ONEPANEL_BASE_URL
                      API key (env only)     ONEPANEL_API_KEY
  --key-id <id>       API key id             ONEPANEL_KEY_ID
  --site <domain>     website domain/alias   ONEPANEL_SITE
  --subpath <name>    sub-site at /<name>/   ONEPANEL_SUBPATH
  --signature <alg>   md5 | hmac-sha256      ONEPANEL_SIGNATURE
  --verify-url <url>  public URL to check    ONEPANEL_VERIFY_URL
  --sha <commit>      deployed commit        DEPLOY_SHA, GITHUB_SHA, else git HEAD
  --target <name>     label for the summary  DEPLOY_TARGET
  --dir <path>        build output (deploy, default: dist)
  --keep <n>          releases to keep (deploy, default: 5, min 2)
  --to <release>      rollback target
  --json              print the result as JSON
  -h, --help          show this help
  -v, --version       show the version`

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'base-url': { type: 'string' },
      'key-id': { type: 'string' },
      'site': { type: 'string' },
      'subpath': { type: 'string' },
      'signature': { type: 'string' },
      'verify-url': { type: 'string' },
      'sha': { type: 'string' },
      'target': { type: 'string' },
      'dir': { type: 'string' },
      'keep': { type: 'string' },
      'to': { type: 'string' },
      'json': { type: 'boolean' },
      'help': { type: 'boolean', short: 'h' },
      'version': { type: 'boolean', short: 'v' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  if (values.version) {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
    return
  }
  const command = positionals[0]
  if (!['deploy', 'rollback', 'list'].includes(command) || positionals.length > 1)
    throw new Error(`Unknown command${command ? ` "${positionals.join(' ')}"` : ''}\n\n${USAGE}`)

  const options = {
    ...compact(optionsFromEnv(process.env)),
    ...compact({
      baseUrl: values['base-url'],
      keyId: values['key-id'],
      site: values.site,
      subpath: values.subpath,
      signature: values.signature,
      verifyUrl: values['verify-url'],
      sha: values.sha,
      target: values.target,
      dir: values.dir,
      keep: values.keep,
      to: values.to,
    }),
  }
  options.summary = summaryWriter(process.env, options)
  if (values.json)
    options.log = (...args) => console.error('[1panel]', ...args)

  if (command === 'list') {
    const result = await list(options)
    if (values.json) {
      console.log(JSON.stringify(result, null, 2))
      return
    }
    console.log(`run directory: ${result.siteDir}${result.subpath ? `, sub-site /${result.subpath}/` : ''}`)
    for (const r of result.releases)
      console.log(`${r === result.live ? '*' : ' '} ${r}`)
    if (!result.releases.length)
      console.log('no releases yet')
    return
  }
  const result = command === 'deploy' ? await deploy(options) : await rollback(options)
  if (values.json)
    console.log(JSON.stringify(result, null, 2))
}

main().catch((error) => {
  console.error(`[1panel] ${error.message}`)
  process.exitCode = 1
})
