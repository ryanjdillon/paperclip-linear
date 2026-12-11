#!/usr/bin/env bash
# Check that the Paperclip pins agree with the base image in the Dockerfile:
# the plugin SDK and shared pins of each plugin, the SDK patch in
# pnpm-workspace.yaml and in the Dockerfile COPY, and the Target of each
# image patch. Usage: check-pins.sh [repo-root]. `just pins` runs it.
set -euo pipefail
cd "${1:-.}"

fail() { echo "pins: $*; see docs/paperclip-patches.md" >&2; exit 1; }

from=$(grep -E '^FROM ghcr\.io/paperclipai/paperclip:' Dockerfile || true)
[ "$(printf '%s\n' "$from" | grep -c .)" = 1 ] \
  || fail "the Dockerfile must have one FROM ghcr.io/paperclipai/paperclip line"
image=${from#FROM }; image=${image%% *}
[[ "$image" == *@* ]] || fail "the Paperclip base image $image is not pinned by digest"
ref=${image%@*}; digest=${image#*@}
tag=${ref#ghcr.io/paperclipai/paperclip:}
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "the base image digest $digest is not sha256:<64 hex>"
[[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "the base image tag $tag is not a version"

for plugin in plugins/*/package.json; do
  for pkg in plugin-sdk shared; do
    pin=$(node -p "(require('./$plugin').devDependencies ?? {})['@paperclipai/$pkg'] ?? ''")
    [ -z "$pin" ] || [ "$pin" = "$tag" ] || fail "$plugin pins @paperclipai/$pkg $pin, the image is $tag"
  done
done

sdk_patch="patches/@paperclipai__plugin-sdk@$tag.patch"
[ -f "$sdk_patch" ] || fail "$sdk_patch does not exist"
grep -qxF "  '@paperclipai/plugin-sdk@$tag': $sdk_patch" pnpm-workspace.yaml \
  || fail "pnpm-workspace.yaml does not patch @paperclipai/plugin-sdk@$tag with $sdk_patch"
grep -qE "^COPY $sdk_patch " Dockerfile \
  || fail "the Dockerfile does not COPY $sdk_patch"

found=0
for patch in patches/paperclip-image/*.patch; do
  [ -e "$patch" ] || continue
  found=1
  grep -qxF "Target: ghcr.io/paperclipai/paperclip:$tag" "$patch" \
    || fail "the Target tag of $patch is not $tag"
  grep -qxF "  @$digest" "$patch" || fail "the Target digest of $patch is not $digest"
done
[ "$found" = 1 ] || fail "there are no patches in patches/paperclip-image"
