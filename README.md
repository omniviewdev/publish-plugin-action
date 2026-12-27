# publish-plugin-action

Upload a built plugin to the Omniview Marketplace and submit it for review.
`action.yml` lists every input.

## Publish without an API key

Add your workflow under **Trust** in the marketplace, then give the publish job
`id-token: write`. No secret is stored in the repository.

```yaml
publish:
  runs-on: [your-runner]
  permissions:
    contents: read
    id-token: write # the marketplace checks this run
  steps:
    # ... checkout and build, or download what another job built
    - uses: omniviewdev/publish-plugin-action@main
      with:
        publisher-slug: your-publisher
        plugin-id: your-plugin
        version: ${{ github.ref_name }}
        changelog-file: release-notes/${{ github.ref_name }}.md
        artifact-path: artifacts
        architectures: darwin_arm64,linux_amd64
```

The action exchanges the job's GitHub OIDC token for a token that works for this
plugin and this run for 15 minutes, gets a new one when it runs out, and revokes
it at the end, also when the job is cancelled. Re-running a cancelled job
continues the draft that it left. Where you can, publish in a job of its own without a cache or a
checkout: any step of a job with `id-token: write` can ask GitHub for a token.

The token goes to `api-url`, so set that only to your marketplace.
`oidc-audience` is separate from it and stays `https://mkt.omniview.dev` unless
the marketplace says otherwise.

## Publish with an API key

```yaml
- uses: omniviewdev/publish-plugin-action@main
  with:
    api-key: ${{ secrets.OMNIVIEW_API_KEY }}
    publisher-slug: your-publisher
    plugin-id: your-plugin
    version: ${{ github.ref_name }}
    artifact-path: artifacts
    architectures: darwin_arm64,linux_amd64
    changelog-file: release-notes/${{ github.ref_name }}.md
```

## Move from a key to a trusted workflow

1. Add the trusted workflow in the marketplace.
2. Add `id-token: write` to the publish job and publish one channel build. While
   `api-key` is set, the action still uses the key.
3. Remove `api-key` and publish again.
4. Check that the version's page says "Published from".
5. Turn on "Only trusted workflows can publish" for the plugin.
6. Revoke the key and delete the repository secret.

## Release notes

A stable release (no prerelease suffix, no `channel`) needs release notes. Pass
`changelog-file` or `changelog`, not both. For example:

```markdown
- Fix pod log streaming after a reconnect
- Add a namespace filter to the events view
```

The notes need letters or digits outside Markdown headings and HTML comments.
Without them the action fails before it creates a submission or uploads anything.
Prereleases and channel releases can omit notes.

Keep one file for each release, and build the path from the same expression as
`version`. A fixed path would publish old notes with every later release. The
action removes a leading `v` from `version` but not from the path, so tag
`v1.2.3` reads `release-notes/v1.2.3.md`. A tag-triggered workflow reads the
file from the tagged commit, so commit the notes before you tag.

## Check a plugin in CI

`check` runs `ov plugin check` and shows each finding on its line of the pull
request. It sends nothing anywhere and needs no secret.

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: omniviewdev/publish-plugin-action/check@main
```

It runs the code of the pull request. Use `pull_request`, never
`pull_request_target` with a checkout of the fork's code.

It sets up Go, Node and pnpm as the plugin's files name them, and builds `ov`
from the plugin's `tools/ov`, else from the newest plugin-sdk release. It runs
the plugin's Go tests and UI tests. `path` is the folder of the plugin, and
`publish: true` also fails for what would keep it from being published.

## Reusable workflow

`.github/workflows/build-and-publish.yml` checks the plugin as `check` does,
with `publish: true`, compiles its binaries and packs them with `ov plugin pack`.
A plugin with a finding of severity error is not published. The UI is in `ui/`.
With `dry-run: true` it stops after packing and keeps the archives as an artifact
of the run.

An archive, which anyone who can install the plugin can read, holds
`plugin.yaml`, `contract.json`, `README.md`, the licence and notice files, the
icon, the built UI, a binary and the data files that `plugin.yaml` names.

It takes `changelog-file` and `changelog` too. There `changelog-file` is relative
to `plugin-path`. Its release notes check runs after the UI and binaries are
built and before anything is uploaded.

To call it without a key, leave the `api-key` secret out and grant the calling
job the two permissions. The trust then names this file as the called workflow,
`omniviewdev/publish-plugin-action/.github/workflows/build-and-publish.yml`.

```yaml
publish:
  permissions:
    contents: read
    id-token: write
  uses: omniviewdev/publish-plugin-action/.github/workflows/build-and-publish.yml@main
  with:
    publisher-slug: your-publisher
    plugin-id: your-plugin
    version: ${{ github.ref_name }}
```

It builds and publishes in one job, so your build steps could also ask for a
token.

It also refuses archives that would publish source: a `*.map` file, an inline
source map, source content, a script under `assets/` with its own comments, or a
binary that names the commit it was built from. A plugin whose source is public
and means to publish these sets `publish-source: true`.

## Report a build

`report-build` tells the marketplace that a release build of a branch is running,
so followers see it before anything is submitted. Send `building` when the run
starts, `testing` once it is packaged, `publishing` before the upload, and end
with `failed`, `cancelled` or `finished`. `failed-job` goes with `failed` only:
`resolve`, `build`, `archive-smoke`, `publish` or `workflow`.

```yaml
report-start:
  runs-on: ubuntu-latest
  permissions:
    id-token: write # with api-key instead, use `permissions: {}`
  steps:
    - uses: omniviewdev/publish-plugin-action/report-build@main
      with:
        publisher-slug: your-publisher
        plugin-id: your-plugin
        state: building
```

A report never fails the job. Each try stops after 10 seconds, and there are at
most three. Without a key, an exchange that reaches a server without the route
(404 during a rollout) is tried up to four more times over 40 seconds. A report that does not get through leaves a warning with the HTTP
status, or a notice for 404. A run for a tag sends nothing. Put reports in their
own jobs that no other job needs, so a release never waits for one and build
steps never see the key or a token.
