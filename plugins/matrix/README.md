# paperclip-matrix

A Paperclip plugin that lets the owner chat with Paperclip's leads in Matrix
(DIL-1150). Hermes holds the Matrix rooms; this plugin is the Paperclip side.

- The owner's text in a lead's room becomes the owner's comment on the
  lead's chat issue. The comment wakes the lead.
- An agent's comment on a chat issue, or on an owner question, goes to the
  lead's room.
- A card that waits on the owner (`ask_user_questions`,
  `request_confirmation`), and an owner question, go to the lead's room with
  numbered options. The owner's tap answers it in Paperclip.

The design and its decisions are in [docs](docs/index.md). It uses the
shared code in [packages/shared](../../packages/shared/README.md).

- Plugin key: `ryanjdillon.paperclip-matrix`
- Path in the image: `/opt/paperclip-plugins/paperclip-matrix`
- Webhook endpoint: `owner-chat`, at
  `/api/plugins/ryanjdillon.paperclip-matrix/webhooks/owner-chat`
- Reconcile job: `reconcile`, every 15 minutes

## Config

| Field | What it is |
| --- | --- |
| `ownerUserId` | The owner's Paperclip user id. Relayed text and answers are the owner's. |
| `leads` | `{ "<lead>": { "agentId": "…", "chatIssueId": "…" } }`. The lead name is the one in the Hermes room map, lower case. |
| `hermesUrl` | Where the plugin sends messages. Default `https://hermes.dillonteknisk.no/webhooks/paperclip`; it must be https. |
| `inboundSecret` | A secret ref: the HMAC secret that Hermes signs its messages to the plugin with. |
| `outboundSecret` | A secret ref: the HMAC secret that the plugin signs its messages to Hermes with. |

Two leads can name one agent. The owner questions and cards of that agent
then go to the lead whose name is first in sort order.

## Capabilities

| Capability | What the plugin uses it for |
| --- | --- |
| `webhooks.receive` | The `owner-chat` endpoint for messages from Hermes. |
| `secrets.read-ref` | Resolve `inboundSecret` and `outboundSecret`. |
| `events.subscribe` | `issue.comment.created`, `agent.run.finished`, `issue.created` and `issue.updated`. |
| `issues.read` | Read an issue to find an owner question and its lead; the reconcile job lists open issues. |
| `issue.comments.read` | Read the full comment of an event, and the comments the reconcile job checks. |
| `issue.comments.create` | The host needs it for each comment a plugin writes. |
| `issue.comments.create_human_attributed` | Write the owner's text and answers as the owner (`actorUserId`), so the comment wakes the assignee and the Linear plugin can forward it. |
| `issue.interactions.read` | List the cards on an issue. |
| `issue.interactions.respond` | Accept or reject a confirmation (`respondInteraction`), and answer questions (`answerQuestions`, the patched SDK; see [the patches page](../../docs/paperclip-patches.md)). |
| `plugin.state.read`, `plugin.state.write` | Delivery dedupe, the Matrix event claims, the sent-state of each message, the open-card index, and the plugin's own comment ids. |
| `jobs.schedule` | The 15-minute reconcile job. |
| `http.outbound` | Send messages to Hermes through the host's `http.fetch`. |

The plugin creates no issues, starts no agents, and reads no agent records.
It acts as the owner only with the fixed `ownerUserId` from its config,
never with an id from a message.

## The contract with Hermes (v1)

Each message is an HTTPS POST with a JSON body. The headers are
`X-Owner-Chat-Timestamp` (unix seconds), `X-Owner-Chat-Delivery` (a UUID),
and `X-Owner-Chat-Signature: sha256=<hex>`, the HMAC-SHA256 over
`<timestamp>.<raw body>`. Each direction has its own secret. The receiver
drops a timestamp more than 60 s from its clock, and a delivery id it has
seen.

Hermes to the plugin:

- `{"type":"owner_message","lead","matrixEventId","text"}`
- `{"type":"answer","issueId","interactionId"|null,"choice":{"index","label"}|null,"text"|null,"matrixEventId"}`

The plugin to Hermes:

- `{"type":"agent_message","lead","issueId","commentId","author","text"}`;
  `author` is the lead name when the agent is a lead, else the agent id.
- `{"type":"card","lead","issueId","interactionId"|null,"kind","prompt","options":[{"index","label"}],"multi"}`;
  `kind` is `ask_user_questions`, `request_confirmation` (option 1 accepts,
  option 2 rejects), or `owner_question` (with `interactionId: null`).
- `{"type":"card_resolved","issueId","interactionId"|null,"answer"}`

### What the plugin answers

The host, not the plugin, writes the HTTP answer of a webhook: 200 when the
plugin returns, 502 when it throws. A plugin cannot answer 401. So:

| Case | Answer | Hermes does |
| --- | --- | --- |
| Done, a duplicate, or a message that is not valid | 200 | Nothing more |
| Bad signature, checked against a fresh secret | 200, nothing done, logged as `rejected` | Nothing more; look in the plugin log |
| Timestamp more than 60 s off | 200, nothing done, logged as `stale` | Nothing more |
| Signature mismatch, and the secret was resolved in the last 10 s | 502 | Retry later; a rotated secret then passes |
| A write failed | 502 | Retry with backoff under the same delivery id |

Hermes must sign each retry again with a new timestamp, under the same
delivery id. A retry with the first timestamp is stale after 60 s.

To Hermes, the plugin sends each message up to 3 times (waits of 1 s and
4 s) on a 5xx or a network error, under one delivery id. A 4xx is not
retried. A message that is not sent stays unsent, and the next event or the
reconcile job sends it again.

## Deploy

1. Create two random secrets (32 bytes or more) as Paperclip company
   secrets, one for each direction. Give the same values to Hermes.
2. Install the plugin from `/opt/paperclip-plugins/paperclip-matrix`, and
   set its config with the two secret refs.
3. Find the plugin's actor id. The host gives each comment that a plugin
   writes the actor type `plugin` and the plugin's install id as the actor.
   Either:
   - read the `id` of the plugin with the key `ryanjdillon.paperclip-matrix`
     from `GET /api/plugins`; or
   - relay one owner message, and find the log line "Learned the matrix
     plugin's actor id" with its `actorId`.
4. Add that actor id to the Linear plugin's `ownerQueue.answerActorIds`.
   Without it, the Linear plugin does not forward the owner's answers from
   Matrix to the Linear mirror.
5. Let the hermes namespace reach the Paperclip service in-cluster
   (NetworkPolicy), and point Hermes at
   `/api/plugins/ryanjdillon.paperclip-matrix/webhooks/owner-chat`.

## Development

```bash
pnpm --filter @ryanjdillon/paperclip-matrix test
pnpm --filter @ryanjdillon/paperclip-matrix build
```
