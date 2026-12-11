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
    scripts/check-pins.sh
    scripts/check-pins-selftest.sh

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
