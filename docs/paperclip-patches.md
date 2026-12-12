# Paperclip patches

The image runs the prebuilt upstream Paperclip image with a small number of
patches. This page tells where the patches are, how the build applies and
checks them, and how to rebase them when Paperclip changes. The decision is
[ADR 0002](adr/0002-patch-prebuilt-paperclip-image.md).

## Where the patches are

| Path | What it patches | Applied by |
| --- | --- | --- |
| `patches/paperclip-image/*.patch` | The server's runtime bundle in the image, `/app/server/dist-runtime/` | The final stage of the `Dockerfile` |
| `patches/paperclip-image/SHA256SUMS` | The SHA-256 of each unpatched file that a patch changes | The same step, before the patches |
| `patches/@paperclipai__plugin-sdk@<version>.patch` | The published plugin SDK (`dist/`), which each plugin bundles | pnpm, at install (`patchedDependencies` in `pnpm-workspace.yaml`) |
| `patches/upstream/*.patch` | The Paperclip source, with tests: the same change in the form proposed upstream | Nothing; it is the reference to rebase from |

Current patches:

- `0001-plugin-answer-questions` (DIL-1149): the plugin host method
  `issues.answerQuestions` and `ctx.issues.answerQuestions(issueId,
  interactionId, { answers, summaryMarkdown?, actorUserId }, companyId)`,
  gated on `issue.interactions.respond`. A plugin can then answer an
  `ask_user_questions` card for the owner.
- `0002-bridge-get-labels` (DIL-1134): the read-only route
  `GET /api/companies/:id/labels` in the runner callback bridge allowlist
  (`DEFAULT_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST`). The host checks each
  request that a sandboxed agent sends through the bridge against this list.
  Agents need the read to find the id of a team label such as `linear:BRY`.
  Label create stays denied: the reconcile Job creates the labels. There is
  no upstream patch for this change.

## How the build fails when a patch is stale

The final stage runs `scripts/apply-paperclip-patches.sh`, then
`scripts/verify-paperclip-patches.mjs`. The build stops when:

1. a file in `SHA256SUMS` is not byte-identical to the pinned base image,
   for example after a base image bump;
2. `git apply --check` finds that a patch does not apply (no fuzz);
3. a patched file is not valid JavaScript (`node --check`);
4. the verify script finds that the patched code does not behave as
   expected (see below).

pnpm stops `pnpm install` when the SDK patch does not apply to the pinned
SDK version. `just check` (the `pins` recipe, `scripts/check-pins.sh`) stops when the
`Dockerfile` base image has no `@sha256:<64 hex>` digest, or when one of
these does not match its tag and digest: the SDK and shared pins of each
plugin, the SDK patch in `pnpm-workspace.yaml` and in the `Dockerfile`
`COPY`, and the `Target:` tag and digest of each image patch.
`scripts/check-pins-selftest.sh` breaks a copy of these files in each of
those ways and checks that the check fails.

## What is tested where

| Where | What it tests | Runs in |
| --- | --- | --- |
| `plugins/linear/tests/answer-questions.spec.ts` | Worker side only: the JSON-RPC request that `ctx.issues.answerQuestions` sends (method and params), and the SDK test harness (capability, member, kind, replay). The harness does not model the addressee policy. | `just check`, CI |
| `scripts/verify-paperclip-patches.mjs` | Bridge: the allowlist allows `GET` labels and denies label create, delete and the routes below labels. Host side, in the patched image: the RPC handler is gated on `issue.interactions.respond` and passes its params on; the host service method, run with stubs for its database and services, runs its checks in order, refuses bad calls before the service, replays a resolved card as `applied: false`, and calls the service with the expected arguments. | The image build, CI |
| `patches/upstream/` tests | Host side against a real database: answer, delivery queued, member and viewer refusal, wrong kind and invalid answers, replay; and the RPC gate. | By hand only (below) |

Nothing in CI tests the worker and the host together, or the addressee
policy and the agent wake. Check those live after a deploy.

### Run the upstream tests by hand

The source patch was tested at `v2026.1117.0` this way. It needs network
access and about 1 GB of disk; Paperclip uses pnpm 9.

```bash
git -C <paperclip-clone> archive v<version> | tar -x -C ./pc && cd pc
git init -q && git add -A && git commit -qm base
git apply <this-repo>/patches/upstream/*.patch
npx pnpm@9.15.4 install --frozen-lockfile --ignore-scripts \
  --filter @paperclipai/server... --filter @paperclipai/plugin-sdk...
npx pnpm@9.15.4 --filter "@paperclipai/server^..." run build   # some packages fail to build; the tests still run
(cd packages/plugins/sdk && npx vitest run tests/host-client-factory.test.ts)
(cd server && npx vitest run src/__tests__/plugin-orchestration-apis.test.ts -t "answerQuestions|respondInteraction")
```

The server tests start an embedded Postgres. If the host cannot run it,
vitest skips them; check that the output says the tests passed, not skipped.

## How to rebase the patches on a Paperclip bump

Do this in the same pull request as the bump of the base image digest and
the SDK pins.

1. Check the upstream release. If it has `issues.answerQuestions`, delete
   the patch files, the `patchedDependencies` entry, and the patch step in
   the `Dockerfile`, and supersede ADR 0002.
2. Copy the target files out of the new image. The chunk names change with
   each release; find the files by content:

   ```bash
   cid=$(docker create ghcr.io/paperclipai/paperclip:<version>@sha256:<digest>)
   docker cp "$cid":/app/server/dist-runtime ./rt && docker rm "$cid"
   grep -l 'async respondInteraction(params)' rt/*.mjs        # host service
   grep -l 'function createHostClientHandlers(' rt/*.mjs      # host RPC handlers
   grep -l 'Route not allowed: ' rt/*.mjs                     # bridge allowlist
   ```

3. In a scratch git repo with those files at `server/dist-runtime/`, make
   the edits that `patches/upstream/` shows, in the bundle's style. For
   `0002`, add the labels route after the `GET` issues route. Run
   `node --check` on each file.
4. Write the `git diff` of each change to its `patches/paperclip-image/*.patch`
   (keep the header), and write `sha256sum server/dist-runtime/<file>` of the
   unpatched files to `SHA256SUMS`. Check that the files are the same in
   each platform of the image index.
5. For the SDK: `pnpm patch @paperclipai/plugin-sdk@<version>`, make the
   edits in `dist/`, `pnpm patch-commit <dir>`, and delete the old patch file.
6. Run `just check` and `docker build .`.
