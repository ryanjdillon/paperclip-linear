# paperclip-matrix

A Paperclip plugin that lets the owner chat with Paperclip's leads in Matrix
(DIL-1150). Hermes holds the Matrix rooms; this plugin is the Paperclip side.

- The owner's text in a lead's room becomes the owner's comment on the
  lead's chat issue. The comment wakes the lead.
- An agent's comment on a chat issue, or on an owner question, goes to the
  lead's room.
- A card that waits on the owner (`ask_user_questions`,
  `request_confirmation`), and an owner question, go to the lead's room with
  numbered options. The owner's tap answers it in Paperclip. An answer to
  an owner question wakes the agent that asked it.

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
| `agents.invoke` | Wake the agent that asked an owner question, after the owner's answer. The question is assigned to the owner, so the owner's comment wakes no agent. The plugin invokes only the issue's `createdByAgentId`, with a fixed prompt that holds no text from the owner, at most 6 times an hour for each issue. |
| `plugin.state.read`, `plugin.state.write` | Delivery dedupe, the Matrix event claims, the sent-state of each message, the open-card index, and the plugin's own comment ids. |
| `jobs.schedule` | The 15-minute reconcile job. |
| `http.outbound` | Send messages to Hermes through the host's `http.fetch`. |

The plugin creates no issues and reads no agent records. It acts as the
owner only with the fixed `ownerUserId` from its config, never with an id
from a message.

A card answer gets one comment, `Owner answer: <label>`: the host keeps the
answer and `summaryMarkdown` in the card's result and writes no comment of
its own (`answerQuestions` in Paperclip v2026.1117.0). The host's
question-response delivery wakes the agent that asked the card.

## The contract with Hermes (v1.1)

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

### What the plugin answers (v1.1)

v1 asked for 200 `{"ok":true}` and 401. The host, not the plugin, writes the
HTTP answer of a webhook (`server/src/routes/plugins.ts` in Paperclip
v2026.1117.0): 200 `{"deliveryId","status":"success"}` when the plugin
returns, and 502 `{"deliveryId","status":"failed","error":"<message>"}` when
it throws. The plugin cannot set the status or the body, except through the
error message. So v1.1 marks a refused delivery with the error message
`owner-chat refused: <reason>`:

| Case | Answer | Hermes does |
| --- | --- | --- |
| Done, or a duplicate (delivery id or Matrix event id) | 200, `"status":"success"` | Nothing more |
| Refused; nothing done | 502, `"error":"owner-chat refused: <reason>"` | A failure; do not retry. Tell the owner. |
| Any other 502 (a failed write, or a signature mismatch while the secret cannot be resolved again yet) | 502, another `error` | Retry with backoff under the same delivery id |

The reasons of a refusal are `bad_signature` (checked against a freshly
resolved secret), `missing_headers`, `stale` (timestamp more than 60 s
off), `invalid` (the body does not match the contract), `unknown_lead`,
`not_found` (no such issue or card, or one that the plugin did not send to
Hermes), `not_for_owner` (the card or issue does not wait on the owner),
`bad_choice` (no option with that index), `already_answered` (someone
answered the card first; the owner's answer did not count, no answer
comment is written, and a `card_resolved` with the real result follows),
and `not_configured`. A refused message with a Matrix event id can be sent
again, corrected, under a new delivery id.

Hermes must sign each retry again with a new timestamp, under the same
delivery id. A retry with the first timestamp is stale after 60 s.

To Hermes, the plugin sends each message up to 3 times (waits of 1 s and
4 s) on a 5xx or a network error, under one delivery id. A 4xx is not
retried. A message that is not sent stays unsent, and the next event or the
reconcile job sends it again.

### What the reconcile job does not catch

The reconcile job is a backstop only for the chat issues, the open owner
questions, and the cards that were already sent. It does not list the
cards on other issues. A card on a task issue that an agent made in a run
that failed (no `agent.run.finished`) and with no agent comment after it
is not sent to the owner until a later comment or finished run on that
issue. A follow-up issue tracks this.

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
