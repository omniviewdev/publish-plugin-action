# publish-plugin-action

Upload a built plugin to the Omniview Marketplace and submit it for review.
`action.yml` lists every input.

```yaml
- uses: omniviewdev/publish-plugin-action@main
  with:
    api-key: ${{ secrets.OMNIVIEW_API_KEY }}
    publisher-slug: your-publisher
    plugin-id: your-plugin
    version: ${{ github.ref_name }}
    changelog-file: release-notes/${{ github.ref_name }}.md
    artifact-path: artifacts
    architectures: darwin_arm64,linux_amd64
```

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

## Reusable workflow

`.github/workflows/build-and-publish.yml` takes `changelog-file` and `changelog`
too. There `changelog-file` is relative to `plugin-path`. Its release notes check
runs after the UI and binaries are built and before anything is uploaded.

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
  permissions: {}
  steps:
    - uses: omniviewdev/publish-plugin-action/report-build@main
      with:
        api-key: ${{ secrets.OMNIVIEW_API_KEY }}
        publisher-slug: your-publisher
        plugin-id: your-plugin
        state: building
```

A report never fails the job. Each try stops after 10 seconds, and there are at
most three. A report that does not get through leaves a warning with the HTTP
status, or a notice for 404. A run for a tag sends nothing. Put reports in their
own jobs that no other job needs, so a release never waits for one and build
steps never see the API key.
