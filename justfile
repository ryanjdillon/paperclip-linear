default:
    @just --list

# Docs, typecheck, tests, and dependency audit. CI runs this recipe.
check: docs pins lint test audit

# Docs are reachable through index files, and links and anchors resolve.
docs:
    python3 scripts/check_docs.py

# The SDK pins, the SDK patch, and the image patches match the Paperclip
# image tag and digest in the Dockerfile (docs/paperclip-patches.md).
pins:
    #!/usr/bin/env bash
    set -euo pipefail
    image=$(grep -o 'ghcr.io/paperclipai/paperclip:[^ ]*' Dockerfile)
    tag=${image#*:}; tag=${tag%@*}; digest=${image#*@}
    fail() { echo "pins: $*; see docs/paperclip-patches.md" >&2; exit 1; }
    for plugin in plugins/*/package.json; do
      for pkg in plugin-sdk shared; do
        pin=$(node -p "(require('./$plugin').devDependencies ?? {})['@paperclipai/$pkg'] ?? ''")
        [ -z "$pin" ] || [ "$pin" = "$tag" ] || fail "$plugin pins @paperclipai/$pkg $pin, the image is $tag"
      done
    done
    grep -q "'@paperclipai/plugin-sdk@$tag': patches/@paperclipai__plugin-sdk@$tag.patch" pnpm-workspace.yaml \
      || fail "pnpm-workspace.yaml does not patch @paperclipai/plugin-sdk@$tag"
    for patch in patches/paperclip-image/*.patch; do
      grep -q "$digest" "$patch" || fail "$patch is not made for $digest"
    done

# Typecheck every package and plugin.
lint:
    pnpm typecheck

# Run the tests of every package and plugin.
test:
    pnpm test

# Check dependencies for known vulnerabilities.
audit:
    pnpm audit

# Build every plugin into its dist/.
build:
    pnpm build
