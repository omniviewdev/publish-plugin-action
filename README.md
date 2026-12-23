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
    changelog-file: release-notes/1.2.3.md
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

The reusable workflow `.github/workflows/build-and-publish.yml` takes the same
two inputs. There `changelog-file` is relative to `plugin-path`, and the check
runs after the build.
