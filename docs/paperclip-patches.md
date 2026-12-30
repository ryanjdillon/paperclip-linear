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
- `0003-agent-self-edit-keys` (DIL-1213): when an agent key edits its own
  record (`PATCH /api/agents/:id` or a configuration rollback), these
  return 403:
  - a change to a sandbox or permission key in `adapterConfig` (such as
    `dangerouslySkipPermissions`, `permissionMode` or `networkScope`);
  - an add, change or removal of an `env` entry that is not a credential
    reference (the rule of `containsOnlyLocalAdapterCredentialRefs`), or a
    change of `args` or `extraArgs`. An empty `args` or `extraArgs` list
    counts as unset;
  - a change of `adapterType` or of the runner harness, and for
    `paperclip_runner` a change of the stored runner engine (`provider`,
    or `acpxAgent` for `acpx`), also when the harness does not change.

  A change of `defaultEnvironmentId` needs the `agents:configure` change
  grant. A PATCH or rollback from any agent sends the configuration that
  the route read as `expectedConfiguration`, so the save returns 409 when
  the row changed after the read (the write fence). The release already
  enforces `expectedConfiguration` in the save; the patch makes the routes
  send it and makes `rollbackConfigRevision` pass it on. Board users are not
  affected; other agents get only the write fence. It is a backport of
  upstream PR #23161 and of our fork commit `66374ea3fe`.

  Limits of the patch:
  - An agent can change a credential reference in its own `env` only when
    the stored `env` holds credential references and nothing else. The
    request replaces the whole `env`. If the agent sends only the
    reference, the other entries are dropped and the `env` check returns
    403. If it sends the other entries too, the release's host-command check
    returns 403. So to rotate a credential of an agent whose `env` also
    holds other entries, an operator must make the change.
  - The comparisons apply the create defaults to both sides, as #23161
    does. For `codex_local`, a stored config without a bypass flag compares
    as `dangerouslyBypassApprovalsAndSandbox: true`, the default. So an
    agent can write that value on a legacy Codex config, or roll back to a
    revision without the flag, and get no 403. The flag then only states
    the default that the agent already ran with.
  - In this release every write stores an `acpx` Codex runner config as
    the native `codex` provider. So an agent cannot store a move from
    `codex` to `acpx`/`codex` (the write stores `codex`), and a self edit of
    an agent that still has a stored `acpx`/`codex` config returns 403
    until an operator saves it once.
  - Not covered: a peer agent that has `agent_config:update` on another
    agent can still change that agent's sandbox, command, adapter and
    environment settings (only the write fence applies). An agent that can
    create or hire agents can give a new agent any sandbox settings.
- `0004-provider-quota-agy-pi` (DIL-1174): provider errors of
  `gemini_local` (Antigravity) and `pi_local` get the error family that
  Paperclip's retry logic reads, as `claude_local` does.
  - The shared ACP engine (the `acpx` engine of `gemini_local` and of the
    Claude and Codex ACP lanes) accepts an adapter option
    `classifyCompletedTurn({ finalOutputText }, now)`. When a turn completes
    and the option returns a failure, the run fails with its `errorCode`,
    `errorFamily` and `retryNotBefore`. `finalOutputText` is the last output
    text chunk of the turn, and is null when a tool call started after it.
    Only `gemini_local` passes the option.
  - Antigravity's ACP server (agy 1.4.3, `quota_errors.py`) reports an
    exhausted quota as one agent text chunk, "Usage Limit Reached", "You
    have reached your current quota for this period." and an optional
    "Your limit will reset in 4 days, 23 hours." or "... on Jan 2, 2027
    07:30 UTC.", and then ends the turn as a success. The `gemini_local`
    classifier matches only that exact text, as the whole last chunk, and
    returns `provider_quota` with the reset time as `retryNotBefore`. agy
    rounds the time down, so the patch adds one of the smallest unit given.
  - `pi_local`: when a run fails and its last provider error starts with
    `429` (pi prints the OpenAI SDK form, such as `429 status code (no
    body)`), or has no status and says rate limit, the result gets
    `errorCode: pi_rate_limited` and `errorFamily: transient_upstream`.
    Paperclip then queues a bounded retry. Only a `402`, or a 429 or an
    error with no status that names a billing quota (`insufficient_quota`,
    "exceeded your current quota", payment required, insufficient
    credits), gets `provider_quota`. A transport error code such as
    `duplex_channel_lost` stays.

  Limits of the patch:
  - An agent can fake the agy text. If an agent's whole last output chunk
    is exactly that text, its own run fails as `provider_quota` and waits
    for the quota (or moves lanes). It gets no other access. A quote of the
    text in a longer chunk, or before a tool call, does not match.
  - agy streams model text in chunks; the patch assumes that the server
    sends the quota text as one chunk (it does in 1.4.3, `server.py`). A
    later agy that changes the text or splits it is not matched, and the
    turn stays a success. The agy CLI (`agy acp`) is not checked.
  - pi gives no `Retry-After`, so a pi rate limit has no `retryNotBefore`;
    the bounded retry uses its own delay. A 429 from the gateway's own rate
    limit (Envoy) is also a rate limit, which is correct.
  - No 429 from airouter and no agy quota message was captured; the
    matches follow the pi and agy source, not live output.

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
| `scripts/verify-paperclip-patches.mjs` | Bridge: the allowlist allows `GET` labels and denies label create, delete and the routes below labels. Host side, in the patched image: the RPC handler is gated on `issue.interactions.respond` and passes its params on; the host service method, run with stubs for its database and services, runs its checks in order, refuses bad calls before the service, replays a resolved card as `applied: false`, and calls the service with the expected arguments. Agent routes: the patch 0003 helpers and their call sites in the PATCH and rollback routes, run with stubs for the services and the real harness, runner normaliser and error exports. The script checks that the names the helpers take from their scope are declared in `agentRoutes` or imported, that each call site is in its route before the write, and that the `defaultEnvironmentId` check is after the adapter block. A self edit returns 403 for: `defaultEnvironmentId` without the grant, `adapterConfig.dangerouslySkipPermissions`, a protected key that `replaceAdapterConfig` drops, an empty `env`, dropped `args`, `extraArgs`, `adapterType`, and the runner engine; the same for rollback. A credential reference sent alone over a stored `env` with other entries also returns 403. A board user and another agent can make these changes. These self edits pass the patch 0003 checks: a key that is not protected, a credential reference over an `env` of credential references only, the drop of an empty `args` list, and `defaultEnvironmentId` set to its stored value. The model leaves out the release's other agent checks (host-command, homeMode), so a passing case does not prove that the real route returns 200. The write fence holds a copy of the read configuration for an agent and is empty for a board user, both routes pass it to the write, and `rollbackConfigRevision` passes it to the save. | The image build, CI |
| `scripts/verify-paperclip-patches.mjs` (patch 0004) | The agy classifier on the three forms of the quota text, on the reset times, and on quotes and near misses that must not match; the engine helper fails only a completed turn and only on the classifier's word; the pi classifier on 429, rate limit, billing quota, 402 and other errors. It also checks that the engine keeps the last output chunk and forgets it at a tool call, that the finalize classifies before it reads the terminal, that only `gemini_local` passes the classifier, and that `pi_local`'s result uses its classifier. Nothing runs a whole ACP turn or pi run. | The image build, CI |
| `patches/upstream/` tests | `0001`, host side against a real database: answer, delivery queued, member and viewer refusal, wrong kind and invalid answers, replay; and the RPC gate. `0003`, the agent routes with mocked services (`agent-permissions-routes.test.ts`): each protected key, `env`, `args` and `extraArgs`, credential references, `replaceAdapterConfig`, adapter, harness and runner engine switch, `defaultEnvironmentId` with and without the grant, rollback, board user and peer agent, the write fence options; and the write fence against a real database (`agent-write-fence.test.ts`): a stale update and a stale rollback return 409. | By hand only (below) |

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
(cd server && npx vitest run src/__tests__/agent-permissions-routes.test.ts src/__tests__/agent-write-fence.test.ts)
```

The server tests start an embedded Postgres. If the host cannot run it,
vitest skips them; check that the output says the tests passed, not skipped.

## How to rebase the patches on a Paperclip bump

Do this in the same pull request as the bump of the base image digest and
the SDK pins.

1. Check the upstream release. If it has `issues.answerQuestions`, delete
   the patch files, the `patchedDependencies` entry, and the patch step in
   the `Dockerfile`, and supersede ADR 0002. If it has all the agent self-edit
   checks of `0003` (`AGENT_PROTECTED_SANDBOX_KEYS` in
   `server/src/routes/agents.ts`, the `env`, `args` and runner engine
   checks, the change grant for `defaultEnvironmentId` and the write fence),
   delete the `0003` patches and their checks in the verify script. If it
   has only some of them, keep the rest in `0003`. If the `gemini_local`
   or `pi_local` adapter sets a quota or rate limit error family itself,
   delete that part of `0004`. When the runner image changes agy, check its
   `quota_errors.py` text against the `0004` pattern.
2. Copy the target files out of the new image. The chunk names change with
   each release; find the files by content:

   ```bash
   cid=$(docker create ghcr.io/paperclipai/paperclip:<version>@sha256:<digest>)
   docker cp "$cid":/app/server/dist-runtime ./rt && docker rm "$cid"
   grep -l 'async respondInteraction(params)' rt/*.mjs        # host service
   grep -l 'function createHostClientHandlers(' rt/*.mjs      # host RPC handlers
   grep -l 'Route not allowed: ' rt/*.mjs                     # bridge allowlist
   grep -l 'function assertNoAgentProcessAdapterMutation(' rt/*.mjs  # agent routes
   grep -l 'rollbackConfigRevision: async (' rt/*.mjs        # agent service
   grep -l 'function createAcpxEngineExecutor(' rt/*.mjs     # shared ACP engine
   grep -l 'function withGeminiAcpDefaults(' rt/*.mjs        # gemini_local and pi_local
   ```

3. In a scratch git repo with those files at `server/dist-runtime/`, make
   the edits that `patches/upstream/` shows, in the bundle's style. For
   `0002`, add the labels route after the `GET` issues route. `0001` and
   `0003` both change `server.mjs`, so make `0003` on top of `0001`: the
   build applies the patches in order. `0004` has no source patch: copy
   its edits from the patch file, on top of `0001` to `0003`, because it
   also changes `chunk-6AEAELMW.mjs`. The verify script calls the `0003`
   helpers with the bundle's names for the values they use (such as
   `asRecord7` and `access2`); it fails when one of these names is not in
   the new bundle, so use the new names in the patch and the script. Run
   `node --check` on each file.
4. Write the `git diff` of each change to its `patches/paperclip-image/*.patch`
   (keep the header), and write `sha256sum server/dist-runtime/<file>` of the
   unpatched files to `SHA256SUMS`. Check that the files are the same in
   each platform of the image index.
5. For the SDK: `pnpm patch @paperclipai/plugin-sdk@<version>`, make the
   edits in `dist/`, `pnpm patch-commit <dir>`, and delete the old patch file.
6. Run `just check` and `docker build .`.
