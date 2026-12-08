// Start the mock panel and keep it running, for the self-test job in CI:
//   node test/serve-mock.mjs <env-file> &
// Writes MOCK_BASE_URL, MOCK_SITE_URL, MOCK_API_KEY and MOCK_SITE to <env-file>
// once listening, ready to append to $GITHUB_ENV.

import { renameSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { startMock1Panel } from './mock-1panel.mjs'

const file = process.argv[2]
if (!file)
  throw new Error('usage: node test/serve-mock.mjs <env-file>')

const mock = await startMock1Panel({ apiKey: 'ci-self-test-key', site: 'self-test.example' })
writeFileSync(`${file}.tmp`, [
  `MOCK_BASE_URL=${mock.url}`,
  `MOCK_SITE_URL=${mock.siteUrl}`,
  `MOCK_API_KEY=${mock.apiKey}`,
  `MOCK_SITE=${mock.site}`,
  '',
].join('\n'))
// Rename so a reader never sees a half-written file.
renameSync(`${file}.tmp`, file)
console.log(`mock 1Panel listening on ${mock.url}`)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await mock.close()
    process.exit(0)
  })
}
