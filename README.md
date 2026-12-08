# deploy-1panel

Deploy a static site to a [1Panel](https://github.com/1Panel-dev/1Panel) (v2) website **through the panel's API**. No SSH, no extra
software on the server. Ships as a GitHub / Gitea Action and as a CLI, with zero dependencies.

Every deploy becomes a new release directory, and the website switches to it in one step, so visitors never see a
half-uploaded site. Rolling back means switching to an older release.

```
<sitePath>/index/releases/
  20261208101500-1a2b3c4/   ← previous
  20261208113000-5d6e7f8/   ← live (nginx root)
```

## How it works

1. Pack the build output into one `tar.gz`, owned by `root` (uid/gid 0). 1Panel keeps archive owners, and the CI
   runner's uid means nothing on the server. A `~deploy.json` marker goes in last.
2. Upload it with `/files/chunkupload` in 5 MiB chunks.
3. `/files/decompress` it into `<sitePath>/index/releases/<UTC time>-<sha7>`. Extraction is asynchronous, and the
   panel copies entries in name order, so the run polls `/files/check` until `~deploy.json` (`~` sorts last) exists.
4. Switch with `/websites/dir/update`. This rewrites `root` in the site's nginx config and reloads OpenResty.
5. Optionally fetch `<verify-url>/~deploy.json` until it reports the new release.
6. Delete the archive and all but the newest `keep` releases.

The quirks seen on real panels are handled, and each is reproduced by the mock in `test/`:
- Every chunk but the last is answered with HTTP 200 and an empty body.
- If the response to the last chunk is lost, the panel has already merged the file and dropped the chunks, so a retry
  fails. The upload then checks whether the merged file exists before failing.

## Requirements

- 1Panel **v2**, with the API enabled (Panel settings → API interface). `hmac-sha256` signatures need v2.5.1 or later;
  `md5` works on every v2 panel.
- A website of type **static** created in 1Panel. Deploy to it by its primary domain or alias.
- Node.js 20 or later and GNU tar or bsdtar on the machine that runs the deploy. GitHub's runners and the usual Gitea
  runner images have both. BusyBox tar is not supported.

## GitHub Actions

```yaml
- uses: aibayanyu20/deploy-1panel@v1
  with:
    base-url: ${{ secrets.ONEPANEL_BASE_URL }}
    api-key: ${{ secrets.ONEPANEL_API_KEY }}
    site: www.example.com
    dir: dist
```

### Inputs

Every input except `command`, `dir` and `keep` falls back to the environment variable in the last column when empty.

| Input | Default | Description | Env fallback |
|---|---|---|---|
| `command` | `deploy` | `deploy`, `rollback` or `list` | |
| `base-url` | | Panel address, e.g. `https://panel.example.com:12345`, with or without `/api/v2` | `ONEPANEL_BASE_URL` |
| `api-key` | | 1Panel API key, always from a secret | `ONEPANEL_API_KEY` |
| `key-id` | | Id of the API key, sent as `1Panel-Key-ID` | `ONEPANEL_KEY_ID` |
| `site` | | Primary domain or alias of the static website | `ONEPANEL_SITE` |
| `signature` | `md5` | `md5` or `hmac-sha256` (1Panel ≥ v2.5.1) | `ONEPANEL_SIGNATURE` |
| `verify-url` | | Public site URL; `<verify-url>/~deploy.json` must report the new release | `ONEPANEL_VERIFY_URL` |
| `dir` | `dist` | Build output, must contain `index.html` | |
| `keep` | `5` | Releases kept after a deploy (≥ 2) | |
| `to` | | `rollback`: release to serve (default: the one before the live one) | |
| `sha` | `GITHUB_SHA` | Commit deployed, names the release and is stored in `~deploy.json` | `DEPLOY_SHA`, `GITHUB_SHA` |
| `target` | | Label of the server in the job summary | `DEPLOY_TARGET` |

### Outputs

| Output | Description |
|---|---|
| `release` | The release now served (for `list`, the live release) |
| `previous-release` | The release served before this deploy or rollback (empty if none) |
| `releases` | `list` only: JSON array of the releases on the server, oldest first |

### One GitHub Environment per server

Make each server a [GitHub Environment](https://docs.github.com/actions/deployment/targeting-different-environments)
holding its settings under the **same names**, and list the environments in a repository variable. Adding or moving a
server is then a settings change, not a code change.

| Where | Name | Kind | Example |
|---|---|---|---|
| Repository | `DEPLOY_TARGETS` | variable | `["docs","docs-cn"]` |
| Each environment | `ONEPANEL_BASE_URL` | **secret** | `https://203.0.113.7:12345` |
| Each environment | `ONEPANEL_API_KEY` | **secret** | |
| Each environment | `ONEPANEL_KEY_ID` | secret, optional | |
| Each environment | `ONEPANEL_SITE` | variable | `www.example.com` |
| Each environment | `ONEPANEL_SIGNATURE` | variable, optional | `hmac-sha256` |
| Each environment | `ONEPANEL_VERIFY_URL` | variable, optional | `https://www.example.com` |

Keep the base URL and the key in **secrets**. On a public repository anyone can read variables in the workflow logs,
and the panel address plus a key is full control of the server.

`DEPLOY_TARGETS` must be a variable, because a matrix cannot read secrets.

```yaml
# .github/workflows/deploy.yml
on:
  push:
    branches: [main]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - run: npm ci && npm run build
      - uses: actions/upload-artifact@v4
        with: { name: site, path: dist }

  deploy:
    needs: build
    strategy:
      fail-fast: false          # one failing server does not hold back the others
      matrix:
        environment: ${{ fromJSON(vars.DEPLOY_TARGETS) }}
    name: deploy (${{ matrix.environment }})
    environment: ${{ matrix.environment }}
    concurrency: deploy-${{ matrix.environment }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v4
        with: { name: site, path: dist }
      - uses: aibayanyu20/deploy-1panel@v1
        with:
          base-url: ${{ secrets.ONEPANEL_BASE_URL }}
          api-key: ${{ secrets.ONEPANEL_API_KEY }}
          key-id: ${{ secrets.ONEPANEL_KEY_ID }}
          site: ${{ vars.ONEPANEL_SITE }}
          signature: ${{ vars.ONEPANEL_SIGNATURE }}
          verify-url: ${{ vars.ONEPANEL_VERIFY_URL }}
          target: ${{ matrix.environment }}
          dir: dist
          # under `on: workflow_run`, GITHUB_SHA is the branch head; pass the tested commit:
          # sha: ${{ github.event.workflow_run.head_sha }}
```

A manual rollback:

```yaml
# .github/workflows/rollback.yml
on:
  workflow_dispatch:
    inputs:
      environment: { type: environment, required: true }
      release: { type: string, required: false, description: Empty = the release before the live one }

jobs:
  rollback:
    environment: ${{ inputs.environment }}
    runs-on: ubuntu-latest
    steps:
      - uses: aibayanyu20/deploy-1panel@v1
        with:
          command: rollback
          to: ${{ inputs.release }}
          base-url: ${{ secrets.ONEPANEL_BASE_URL }}
          api-key: ${{ secrets.ONEPANEL_API_KEY }}
          key-id: ${{ secrets.ONEPANEL_KEY_ID }}
          site: ${{ vars.ONEPANEL_SITE }}
          signature: ${{ vars.ONEPANEL_SIGNATURE }}
          verify-url: ${{ vars.ONEPANEL_VERIFY_URL }}
          target: ${{ inputs.environment }}
```

## Gitea Actions

Reference the action by its full URL:

```yaml
- uses: https://github.com/aibayanyu20/deploy-1panel@v1
  with:
    base-url: ${{ secrets.ONEPANEL_BASE_URL }}
    api-key: ${{ secrets.ONEPANEL_API_KEY }}
    site: ${{ vars.ONEPANEL_SITE }}
    dir: dist
```

The action runs on `node24`, which needs act_runner **v0.2.13** (August 2025) or later
([gitea/runner#737](https://gitea.com/gitea/runner/pulls/737)). On an older runner, call the CLI instead:

```yaml
- run: npx --yes deploy-1panel@1 deploy --dir dist
  env:
    ONEPANEL_BASE_URL: ${{ secrets.ONEPANEL_BASE_URL }}
    ONEPANEL_API_KEY: ${{ secrets.ONEPANEL_API_KEY }}
    ONEPANEL_SITE: ${{ vars.ONEPANEL_SITE }}
```

Gitea has no per-environment secrets. For several servers, give each its own secret names (for example
`ONEPANEL_API_KEY_CN`) and add one step or matrix entry per server.

## CLI

```sh
export ONEPANEL_BASE_URL=https://panel.example.com:12345
export ONEPANEL_API_KEY=...            # read from the environment only, never a flag
export ONEPANEL_SITE=www.example.com

npx deploy-1panel deploy --dir dist --keep 5
npx deploy-1panel list                 # * marks the live release
npx deploy-1panel rollback             # the release before the live one
npx deploy-1panel rollback --to 20261208101500-1a2b3c4
```

Every setting has a flag (`--base-url`, `--key-id`, `--site`, `--signature`, `--verify-url`, `--sha`, `--target`); run
`npx deploy-1panel --help` for the list. `--json` prints the result as JSON. Without `--sha`, `DEPLOY_SHA` or
`GITHUB_SHA`, the release is named after `git rev-parse HEAD`. When `GITHUB_STEP_SUMMARY` is set (GitHub and Gitea
both set it), each run adds one line to the job summary.

The functions are exported too:

```js
import { deploy, list, rollback } from 'deploy-1panel'

const { release, previous, removed } = await deploy({ baseUrl, apiKey, site, dir: 'dist', sha })
```

## API key hygiene

A 1Panel API key has no scopes: it can do anything the panel can, which is root on the server. So:

- Create **one key per project per server**, so revoking one does not break the others.
- Give it an **expiry**, and restrict the API to the CI's IP range in 1Panel's API settings if your runners have
  stable addresses.
- Store it only in a secret, and prefer `hmac-sha256` signatures on v2.5.1 or later.

## Development

```sh
npm test
```

`test/mock-1panel.mjs` is an HTTP mock of the v2 endpoints used here. It checks both signature schemes, the timestamp
window and the key id, answers non-final chunks with empty bodies, can drop the last chunk's response or fail a chunk,
extracts asynchronously in name order, and records any archive entry not owned by root. CI runs the tests on Ubuntu
(GNU tar) and macOS (bsdtar) with Node 20 and 24. It also runs this repository as an action (`uses: ./`) against
`test/serve-mock.mjs`.

### Releasing

1. Bump `version` in `package.json`, commit, and tag `vX.Y.Z`.
2. Move the major tag: `git tag -f v1 && git push -f origin v1`.
3. Publish: `npm publish`.

## License

MIT
