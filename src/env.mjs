// Settings shared by the CLI and the Action: the ONEPANEL_* environment
// variables, the CI commit / run, and the job summary.

import { appendFileSync } from 'node:fs'

function read(env, name) {
  const value = env[name]?.trim()
  return value || undefined
}

/** Options from ONEPANEL_* and the CI environment (GitHub Actions or Gitea Actions). */
export function optionsFromEnv(env) {
  return {
    baseUrl: read(env, 'ONEPANEL_BASE_URL'),
    apiKey: read(env, 'ONEPANEL_API_KEY'),
    keyId: read(env, 'ONEPANEL_KEY_ID'),
    site: read(env, 'ONEPANEL_SITE'),
    subpath: read(env, 'ONEPANEL_SUBPATH'),
    signature: read(env, 'ONEPANEL_SIGNATURE'),
    verifyUrl: read(env, 'ONEPANEL_VERIFY_URL'),
    // Under workflow_run, GITHUB_SHA is the branch head, not the tested commit.
    sha: read(env, 'DEPLOY_SHA') || read(env, 'GITHUB_SHA'),
    target: read(env, 'DEPLOY_TARGET'),
    runUrl: ciRunUrl(env),
  }
}

export function ciRunUrl(env) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = env
  return server && repo && run ? `${server}/${repo}/actions/runs/${run}` : undefined
}

/** One line per server in the job summary, when the CI provides one. */
export function summaryWriter(env, { target, site }) {
  const file = read(env, 'GITHUB_STEP_SUMMARY')
  if (!file)
    return undefined
  return (text) => {
    try {
      appendFileSync(file, `- ${target ? `**${target}** ` : ''}\`${site}\`: ${text}\n`)
    }
    catch {
      // A summary is a nicety; never fail a deploy over it.
    }
  }
}

/** Drop undefined / empty values so they do not override defaults. */
export function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined && v !== ''))
}
