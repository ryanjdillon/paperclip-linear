#!/bin/sh
# Apply patches/paperclip-image/*.patch to the Paperclip image's runtime
# bundle. The Dockerfile runs this in the final stage, in /app.
#
# It fails the build when:
# - a target file is not byte-identical to the file the patches were made
#   against (SHA256SUMS), for example after a base image bump;
# - a patch does not apply cleanly (git apply, no fuzz);
# - a patched file is not valid JavaScript.
# docs/paperclip-patches.md says how to rebase the patches.
set -eu

patch_dir=${1:?usage: apply-paperclip-patches.sh <patch-dir> [app-dir]}
app_dir=${2:-/app}
cd "$app_dir"

fail() {
  echo "paperclip patches: $*" >&2
  echo "paperclip patches: see docs/paperclip-patches.md to rebase them" >&2
  exit 1
}

sha256sum --check --strict "$patch_dir/SHA256SUMS" \
  || fail "the base image files are not the ones the patches were made against"

found=0
for patch in "$patch_dir"/*.patch; do
  [ -e "$patch" ] || continue
  found=1
  git apply --check --verbose "$patch" || fail "$(basename "$patch") does not apply"
  git apply "$patch"
  echo "paperclip patches: applied $(basename "$patch")"
done
[ "$found" = 1 ] || fail "no patches in $patch_dir"

# Every patched file must still parse.
awk '{ print $2 }' "$patch_dir/SHA256SUMS" | while read -r file; do
  node --check "$file" || fail "$file does not parse after patching"
done
