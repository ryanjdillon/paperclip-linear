# paperclip-linear

A pnpm workspace with the owner's Paperclip plugins, the code they share, and
the Paperclip image that runs them (ADR 0001 in `docs/adr/`).

- `plugins/linear`: makes Linear the source of truth for work Paperclip's
  agents do: intake from Linear agent sessions, status back as agent
  activity, and Linear tools for agents.
- `plugins/matrix`: relays between Paperclip's leads and the owner's
  Matrix rooms, through Hermes (DIL-1150).
- `packages/shared`: code that more than one plugin can use. Code that knows
  one remote system stays in its plugin.

## Linear

- Team: `software` (issue prefix `DIL`)
- Project: paperclip-linear
- Repo: https://github.com/ryanjdillon/paperclip-linear (public)

## Tech stack

- TypeScript Paperclip plugins built with esbuild, tested with vitest; pnpm
  workspace (version in the root `package.json` `packageManager`)
- `packages/shared` is TypeScript source; each plugin bundles it, so it
  stays a dev dependency and is never installed in the image
- `@paperclipai/plugin-sdk` and `@paperclipai/shared` in each plugin pinned to the exact
  Paperclip release under test; upgrade both with the Paperclip instance
- Dependency install scripts are off (`pnpm-workspace.yaml` `allowBuilds`)
- Linear GraphQL API and webhooks, as an OAuth app installed with `actor=app`

## Common commands

```bash
nix develop                      # node 24, pnpm, just, prek, python3
pnpm install --frozen-lockfile
just check                       # docs, typecheck, tests, pnpm audit (CI runs this)
just build                       # build every plugin into its dist/
pnpm --filter @ryanjdillon/paperclip-linear dev   # watch build into dist/
```

## Architecture

Repo-wide decisions are in `docs/adr/`. Each plugin has its own docs; for
the Linear plugin see `plugins/linear/docs/developer/design.md` and the
decision records in `plugins/linear/docs/developer/adr/`.

These stay stable, because the cluster config depends on them: the repo
name, the image `ghcr.io/ryanjdillon/paperclip-linear`, the install paths
`/opt/paperclip-plugins/paperclip-linear` (with `dist/rotate.js`) and
`/opt/paperclip-plugins/paperclip-matrix`, the plugin keys
`ryanjdillon.paperclip-linear` and `ryanjdillon.paperclip-matrix`, the
`owner-chat` webhook endpoint, and the plugin config shapes.

## Invariants (Linear plugin)

- Linear owns which work exists and its fields; the plugin never creates a
  Linear issue from Paperclip-only work. The exceptions are the mirror
  rules: issues that agents assign to the owner, when `ownerQueue` is set
  (ADR 0009), and issues that agents label `linear:<TEAM>` for a team in
  `mirrorTeams` (ADR 0010).
- A mirror record keeps its rule, so an issue never gets two Linear issues.
- Every write to Linear has an idempotency key recorded before the call.
- The webhook handler answers within Linear's 5-second limit; slow work goes
  to a job.
- Every agent action on a linked issue traces to the Linear user who
  delegated it.

## Drift discipline

| When you change | Also update |
| --- | --- |
| A design decision about the repo | add or supersede an ADR in `docs/adr/`, same commit |
| A design decision about one plugin | add or supersede an ADR in `plugins/<name>/docs/developer/adr/`, same commit |
| Routing or what appears in Linear | `plugins/linear/docs/user/index.md` |
| The version | the root, every package and plugin `package.json`, and each plugin manifest, in one commit |
| Any doc added, moved, or removed | the `index.md` of its directory |
| The Paperclip version | rebase or delete the patches in `patches/` (`docs/paperclip-patches.md`) |

# SYSTEM.md

<!-- Rules for all repos, not only this repo. A periodic process moves them to
     SYSTEM.md in ryanjdillon/agents. Keep this heading. See docs/promotion.md
     in that repo. -->
