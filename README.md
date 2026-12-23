# publish-plugin-action

Upload a built plugin to the Omniview Marketplace and submit it for review.
`action.yml` lists every input.

```yaml
- uses: omniviewdev/publish-plugin-action@v1.5.0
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
