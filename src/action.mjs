// Entry point of the GitHub / Gitea Action (action.yml). Reads the inputs from
// INPUT_* without @actions/core, so the action ships with no dependencies and
// no build step. An empty input falls back to the matching ONEPANEL_* variable.

import { appendFileSync } from 'node:fs'
import process from 'node:process'
import { deploy, list, rollback } from './core.mjs'
import { compact, optionsFromEnv, summaryWriter } from './env.mjs'

function input(env, name) {
  return env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`]?.trim() || undefined
}

// Workflow commands need %, CR and LF escaped.
function escapeData(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function setOutput(env, name, value) {
  const file = env.GITHUB_OUTPUT
  if (!file)
    return
  const delimiter = `deploy_1panel_${Math.random().toString(36).slice(2)}`
  appendFileSync(file, `${name}<<${delimiter}\n${value ?? ''}\n${delimiter}\n`)
}

async function run(env) {
  const command = input(env, 'command') || 'deploy'
  if (!['deploy', 'rollback', 'list'].includes(command))
    throw new Error(`command must be deploy, rollback or list, got ${command}`)

  const options = {
    ...compact(optionsFromEnv(env)),
    ...compact({
      baseUrl: input(env, 'base-url'),
      apiKey: input(env, 'api-key'),
      keyId: input(env, 'key-id'),
      site: input(env, 'site'),
      subpath: input(env, 'subpath'),
      signature: input(env, 'signature'),
      verifyUrl: input(env, 'verify-url'),
      sha: input(env, 'sha'),
      target: input(env, 'target'),
      dir: input(env, 'dir'),
      keep: input(env, 'keep'),
      to: input(env, 'to'),
    }),
  }
  // Secrets are masked already; this also covers a key passed some other way.
  for (const secret of [options.apiKey, options.baseUrl]) {
    if (secret)
      console.log(`::add-mask::${escapeData(secret)}`)
  }
  options.summary = summaryWriter(env, options)

  if (command === 'list') {
    const result = await list(options)
    console.log(`run directory: ${result.siteDir}${result.subpath ? `, sub-site /${result.subpath}/` : ''}`)
    for (const r of result.releases)
      console.log(`${r === result.live ? '*' : ' '} ${r}`)
    setOutput(env, 'release', result.live)
    setOutput(env, 'releases', JSON.stringify(result.releases))
    return result
  }
  const result = command === 'deploy' ? await deploy(options) : await rollback(options)
  setOutput(env, 'release', result.release)
  setOutput(env, 'previous-release', result.previous)
  return result
}

run(process.env).catch((error) => {
  console.log(`::error title=deploy-1panel::${escapeData(error.message)}`)
  process.exitCode = 1
})
