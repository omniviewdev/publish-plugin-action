#!/usr/bin/env bash
# The Go, Node and pnpm that the files of the plugin name, as outputs of the step.
set -euo pipefail
path="${PLUGIN_PATH%/}"
ui="$path/ui/package.json"

go_file='' go_version=stable
[ ! -f "$path/go.mod" ] || go_file="$path/go.mod" go_version=''

# pnpm/action-setup refuses a version beside another one in packageManager, so only one of the two is given.
has_ui=false pnpm_file=package.json pnpm_version="$PNPM_VERSION" lock=''
if [ -f "$ui" ]; then
  has_ui=true
  [ ! -f "$path/ui/pnpm-lock.yaml" ] || lock="$path/ui/pnpm-lock.yaml"
  if [ -z "$pnpm_version" ]; then
    if grep -q '"packageManager"[[:space:]]*:[[:space:]]*"pnpm@' "$ui"; then
      pnpm_file="$ui"
    elif ! grep -qs '"packageManager"[[:space:]]*:' package.json; then
      pnpm_version=10
    fi
  fi
fi

node_version="$NODE_VERSION" node_file=''
if [ -z "$node_version" ]; then
  for file in "$path/ui/.nvmrc" "$path/ui/.node-version" "$path/.nvmrc" "$path/.node-version"; do
    [ ! -f "$file" ] || { node_file="$file"; break; }
  done
  if [ -z "$node_file" ]; then
    # setup-node reads engines.node of a package.json.
    if [ -f "$ui" ] && grep -q '"engines"' "$ui" && grep -q '"node"[[:space:]]*:' "$ui"; then
      node_file="$ui"
    else
      node_version=24
    fi
  fi
fi

{
  echo "go-file=$go_file"
  echo "go-version=$go_version"
  echo "ui=$has_ui"
  echo "pnpm-file=$pnpm_file"
  echo "pnpm-version=$pnpm_version"
  echo "node-file=$node_file"
  echo "node-version=$node_version"
  echo "lock=$lock"
} >> "$GITHUB_OUTPUT"
