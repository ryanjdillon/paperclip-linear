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

## How the build fails when a patch is stale

The final stage runs `scripts/apply-paperclip-patches.sh`, then
`scripts/verify-paperclip-patches.mjs`. The build stops when:

1. a file in `SHA256SUMS` is not byte-identical to the pinned base image,
   for example after a base image bump;
2. `git apply --check` finds that a patch does not apply (no fuzz);
3. a patched file is not valid JavaScript (`node --check`);
4. the verify script finds no `issues.answerQuestions` host handler, finds
   that it is not gated on `issue.interactions.respond`, or finds that the
   host service does not run the expected checks.

pnpm stops `pnpm install` when the SDK patch does not apply to the pinned
SDK version. The plugin test `plugins/linear/tests/answer-questions.spec.ts`
checks the JSON-RPC request that `ctx.issues.answerQuestions` sends, so
the worker side and the host side use the same method and params.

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
   ```

3. In a scratch git repo with those files at `server/dist-runtime/`, make
   the edits that `patches/upstream/` shows, in the bundle's style. Run
   `node --check` on each file.
4. Write the `git diff` to `patches/paperclip-image/0001-*.patch` (keep the
   header), and write `sha256sum server/dist-runtime/<file>` of the
   unpatched files to `SHA256SUMS`. Check that the files are the same in
   each platform of the image index.
5. For the SDK: `pnpm patch @paperclipai/plugin-sdk@<version>`, make the
   edits in `dist/`, `pnpm patch-commit <dir>`, and delete the old patch file.
6. Run `just check` and `docker build .`.
