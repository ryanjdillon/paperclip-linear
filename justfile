default:
    @just --list

# Docs, typecheck, tests, and dependency audit. CI runs this recipe.
check: docs lint test audit

# Docs are reachable through index files, and links and anchors resolve.
docs:
    python3 scripts/check_docs.py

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
