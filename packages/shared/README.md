# paperclip-shared

Code that more than one of the owner's Paperclip plugins uses. It is
TypeScript source in the workspace; each plugin bundles it with esbuild.

- `webhook.ts`: the check of a signed delivery (HMAC-SHA256 of the raw body,
  a recent timestamp, a delivery id) and delivery-id dedupe in plugin state.
  A plugin gives the header names and the timestamp field of its system.
- `secret-cache.ts`: keeps resolved secrets for a short time, so a burst of
  deliveries stays below the host's limit of secret resolves.
- `state.ts`: instance-scope state keys, and `recordOnce`, which records a
  key only when nothing is there yet.
- `idempotency.ts`: outbound write keys, stable UUIDs for remote creates, and
  a content hash for idempotency keys.

Code that knows one remote system, for example Linear's header names, stays
in that plugin.

```bash
pnpm --filter @ryanjdillon/paperclip-shared test
```
