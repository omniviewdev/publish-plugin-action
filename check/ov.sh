#!/usr/bin/env bash
# Builds ov: the version that the plugin's tools/ov pins, else the newest release of the SDK.
set -euo pipefail
export GOWORK=off GOTOOLCHAIN=auto
path="${PLUGIN_PATH%/}"
sdk=github.com/omniviewdev/plugin-sdk
out="$RUNNER_TEMP/ov/ov$(go env GOEXE)"

# The SDK's go.mod has replace lines, so `go run …/cmd/ov@version` refuses it: the release is built in the module cache.
# It is downloaded as a module, which the checksum database vouches for, whatever the runner's own settings are.
newest() {
  local tmp tag dir
  local -x GOENV=off GOSUMDB=sum.golang.org GOPRIVATE= GONOSUMDB=
  tmp="$(mktemp -d)"
  tag="$(cd "$tmp" && go list -m -f '{{.Version}}' "$sdk@latest")"
  (cd "$tmp" && go mod download "$sdk@$tag")
  dir="$(cd "$tmp" && go list -m -f '{{.Dir}}' "$sdk@$tag")"
  go build -C "$dir" -o "$out" ./cmd/ov
  echo "ov: the newest release, plugin-sdk $tag"
}

pinned="$path/tools/ov/go.mod"
if [ -f "$pinned" ]; then
  go build -C "$path/tools/ov" -o "$out" "$sdk/cmd/ov"
  help="$("$out" plugin check --help 2>&1 || true)"
  if [[ "$help" != *--publish* || ($SOURCE_MAPS == true && "$help" != *--source-maps*) ]]; then
    echo "::warning file=${pinned#./}::tools/ov pins a plugin-sdk whose ov cannot run this check; the newest release is used. Raise the pin."
    newest
  fi
else
  newest
fi
echo "ov=$out" >> "$GITHUB_OUTPUT"
