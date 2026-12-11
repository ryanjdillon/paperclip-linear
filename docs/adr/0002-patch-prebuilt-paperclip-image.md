# 0002. Patch the prebuilt Paperclip image

- Status: Accepted
- Date: 2026-12-11

## Context

A plugin cannot answer an `ask_user_questions` card: the plugin SDK only
accepts or rejects other kinds of interaction (DIL-1149). The fix is in
Paperclip, and the owner decides when to propose it upstream. Until a
release has it, this repo must carry the change. The image builds from the
prebuilt `ghcr.io/paperclipai/paperclip` image, pinned by digest, and had
no way to patch it.

## Decision

Patch the prebuilt image in the final stage of the `Dockerfile`:

- `patches/paperclip-image/*.patch` change the server's runtime bundle,
  `/app/server/dist-runtime/`, which the image runs. `SHA256SUMS` pins the
  unpatched files of the pinned digest. A script checks the hashes, applies
  each patch with `git apply` (no fuzz), and checks that each file parses.
  A verify script then calls the patched host RPC handlers. Any failure
  stops the build.
- The worker side is a pnpm patch of `@paperclipai/plugin-sdk`
  (`patchedDependencies`), which each plugin bundles.
- `patches/upstream/` keeps the same change as a source patch with tests,
  to rebase from and to propose upstream.

How to rebase the patches is in
[the patches page](../paperclip-patches.md).

## Alternatives considered

- **Build Paperclip from source at the pinned tag with `patches/*.patch`.**
  The patch would be in readable source, but the build would compile the
  whole Paperclip monorepo, its UI, and its native dependencies for two
  platforms. It is slower, has more inputs that can change, and does not
  give the image that upstream tested.
- **Add a typed helper in `packages/shared` that sends the RPC.** The
  plugin context does not expose a raw host call, so the helper would need
  SDK internals. A pnpm patch keeps the method on `ctx.issues`, where it
  will be when upstream has it.

## Consequences

Each Paperclip bump must rebase the patches: the bundle's chunk names and
line positions change with each release. The hash check makes a stale
patch fail the image build, not the running server. Source maps of the
patched files no longer match the code. When upstream has the method,
delete the patches and supersede this record.
