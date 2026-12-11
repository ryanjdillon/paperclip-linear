# 0001. One repo for the owner's Paperclip plugins

- Status: Accepted
- Date: 2026-12-11

## Context

A second plugin, for Matrix (DIL-1150), needs the same webhook checks,
plugin-state helpers, and outbound idempotency keys as the Linear plugin.
This repo builds the Paperclip image that the owner's cluster config pins,
`ghcr.io/ryanjdillon/paperclip-linear`, with the Linear plugin at
`/opt/paperclip-plugins/paperclip-linear`.

## Decision

Make this repo a pnpm workspace:

- `packages/shared` holds the code that more than one plugin can use. It
  is TypeScript source; each plugin bundles it with esbuild, so it is never
  installed in the image.
- `plugins/<name>` holds one plugin, with its own docs and decision records.
- The repo keeps its name, the image name, the plugin keys, and the install
  path of each plugin in the image.
- The repo has one version. A release sets the same version in the root,
  every package, and every plugin manifest, and tags `v<version>`.

## Alternatives considered

- **One repo for each plugin, with a published shared package.** Each change
  to the shared code needs a release and a bump in each plugin, and each
  plugin builds its own Paperclip image.
- **Copy the shared code into each plugin.** A fix to the webhook check then
  has to be made more than one time.

## Consequences

The repo name says Linear, but holds more than the Linear plugin; a rename
would also change the image name that the cluster config pins. A change to
`packages/shared` can change each plugin, so CI tests all of them.
