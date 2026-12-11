#!/usr/bin/env bash
# Self-test of check-pins.sh: it passes on the repo as it is, and fails on
# each broken copy below. `just pins` runs it.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

copy() {
  rm -rf "$work/r" && mkdir -p "$work/r/plugins"
  cp "$repo/Dockerfile" "$repo/pnpm-workspace.yaml" "$work/r/"
  cp -r "$repo/patches" "$work/r/"
  for manifest in "$repo"/plugins/*/package.json; do
    name=$(basename "$(dirname "$manifest")")
    mkdir -p "$work/r/plugins/$name"
    cp "$manifest" "$work/r/plugins/$name/"
  done
}

copy
"$repo/scripts/check-pins.sh" "$work/r" || { echo "pins self-test: the repo does not pass" >&2; exit 1; }

expect_fail() {
  local name=$1; shift
  copy
  "$@"
  if "$repo/scripts/check-pins.sh" "$work/r" 2>/dev/null; then
    echo "pins self-test: no failure for: $name" >&2
    exit 1
  fi
}

expect_fail "FROM without a digest" \
  sed -i -E 's#^(FROM ghcr\.io/paperclipai/paperclip:[^@ ]+)@sha256:[0-9a-f]+#\1#' "$work/r/Dockerfile"
expect_fail "a short digest" \
  sed -i -E 's#^(FROM ghcr\.io/paperclipai/paperclip:[^@ ]+@sha256:)[0-9a-f]{4}#\1#' "$work/r/Dockerfile"
expect_fail "another digest" \
  sed -i -E 's#^(FROM ghcr\.io/paperclipai/paperclip:[^@ ]+@sha256:)[0-9a-f]#\1f#' "$work/r/Dockerfile"
expect_fail "another patch Target tag" \
  sed -i -E 's#^(Target: ghcr\.io/paperclipai/paperclip:).*#\10.0.0#' "$work/r"/patches/paperclip-image/*.patch
expect_fail "another SDK patch COPY path" \
  sed -i -E 's#^COPY patches/@paperclipai__plugin-sdk@[^ ]+\.patch #COPY patches/@paperclipai__plugin-sdk@0.0.0.patch #' "$work/r/Dockerfile"
expect_fail "another SDK pin" \
  sed -i -E 's#("@paperclipai/plugin-sdk": ")[^"]+"#\10.0.0"#' "$work/r"/plugins/*/package.json

echo "pins self-test: passed"
