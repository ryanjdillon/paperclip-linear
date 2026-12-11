# 0001. Relay the owner chat through events, with sent-state and a reconcile backstop

- Status: Accepted
- Date: 2026-12-11

## Context

The owner wants to chat with Paperclip's leads in Matrix (DIL-1144). Hermes
holds the Matrix rooms and their E2EE keys. Paperclip has the leads, their
chat issues, the cards that wait on the owner, and the owner questions.
The contract between Hermes and this plugin is v1, in a comment on DIL-1150.
A reply must reach the owner within about 5 s of its comment, with no poll.

## Decision

**Events deliver; a job repairs.** `issue.comment.created` sends an agent's
comment, and then checks the issue's cards. `agent.run.finished` (when its
payload has an issue id) checks the cards of the run's issue.
`issue.created` and `issue.updated` send an owner question, and tell Hermes
when a sent one is closed. A reconcile job every 15 minutes sends again what
a lost event or a failed send left behind. It reads the chat issues, the
open owner questions, and the issues in an index of open cards, because
plugin state cannot be listed.

**One sent-state for each message.** The subject of a message
(`comment:<id>`, `card:<id>`, `card-resolved:<id>`, `owner-question:<id>`,
`owner-question-resolved:<id>`) is the key of its sent-state, which is
recorded with `recordOnce` after Hermes answers 2xx. The delivery id is a
stable UUID of the company and the subject. So a failed send is sent again,
and a send whose record was lost carries a delivery id that Hermes has
already seen. The reconcile job sends no comment older than the first valid
config or 24 hours.

**Inbound acts once for each Matrix event.** The webhook checks the
signature, then the timestamp, then dedupes the delivery id. The handler
claims the Matrix event id before it writes. When a write fails, it gives
back the claim and the delivery id and throws, so the host answers 502 and
Hermes retries. The webhook names no company: the company is the one whose
inbound secret signed the delivery.

**The owner is fixed.** The plugin writes and answers only as the
`ownerUserId` in its config. A card goes to the owner when it names the
owner, or names no addressee. An answer refers to an option by index; the
plugin takes the label from the card as Paperclip has it now, not from the
message. The plugin answers only a card or an owner question that it sent to
Hermes (its sent-state); others are refused as `not_found`. When the host
says that its answer was not applied (someone answered first), the plugin
writes no answer comment, refuses the message as `already_answered`, and
sends `card_resolved` with the real result.

**The loop guard uses the plugin's comment ids and actor id.** The host
gives each comment that a plugin writes the actor type `plugin` and the
plugin's install id, also when the comment has the owner as author. The
plugin records the id of each comment it writes, and learns its actor id
from the first event of one. Only comments with the actor type `agent`, and
an agent author on the fetched comment, go to Hermes.

**Answers are also comments.** A card answer is written first (a human
comment can supersede a pending card), then the comment
`Owner answer: <label>`, so the Linear mirror shows it. An owner question
has no card, so its answer is that one comment.

**The signature is not the shared `checkSignedDelivery`.** The contract signs
`<timestamp>.<raw body>` with the timestamp in a header and a `sha256=`
prefix; the shared check reads the timestamp from the body and signs the
body alone. The plugin uses the shared HMAC compare, header reader, delivery
dedupe, `recordOnce`, `stableUuid`, `outboundKey` and `SecretCache`, and
does not change `packages/shared`.

## Alternatives considered

- **Record the sent-state before the send.** A failed send would then never
  be sent again. Hermes dedupes by delivery id, so a send after the record
  is safe and a lost message is not.
- **Poll the chat issues.** Slower, and costs reads every minute for chats
  that are mostly idle.
- **Change the shared webhook check to take a timestamp header.** It would
  need a review of the shared code for one plugin's format.

## Consequences

- The host answers 200 or 502, never 401, and writes the body itself; only
  the error message of a 502 comes from the plugin. So a refused delivery
  (a bad signature checked against a fresh secret, a stale timestamp, an
  unknown lead, and the like) throws `owner-chat refused: <reason>`, and
  Hermes does not retry it (contract v1.1, in the README). Hermes must sign
  each retry with a new timestamp.
- The reconcile job lists no task issues. A card on a task issue, made in
  a run that failed and followed by no agent comment, is missed until a
  later event on that issue (a follow-up issue tracks it).
- A card with more than one question goes to the owner to read, with no
  options; an answer from Matrix is only a comment.
- An owner question is assigned to the owner, so the owner's comment wakes
  no agent, and the Linear copy of the answer is the Linear app's and wakes
  nobody. The plugin wakes the issue's `createdByAgentId` with
  `agents.invoke`, as the Linear plugin does for owner items: a fixed
  prompt, once for each Matrix event, at most 6 times an hour for each
  issue.
- Each step of an answer (resolve the card, write the comment, wake the
  asker) has a record under the Matrix event id. When the card answer
  works and the comment fails, the retry finds the card resolved by this
  event and writes the missing comment.
