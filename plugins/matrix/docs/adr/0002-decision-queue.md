# 0002. A decision queue in the lead room, one decision at a time

- Status: Accepted
- Date: 2026-12-11
- Changes: the consequence of [0001](0001-owner-chat-relay.md) that a card
  with more than one question goes to the owner with no options.

## Context

The owner got many decisions at once: one card for each, and once one card
with many questions and no options (DIL-1158). The owner wants one decision
at a time, an answer in plain text (`1`, `1, 2`, or own words), and then the
next one. The owner chose the CoS room for it, not a new room. While
decisions wait, each owner message in the room answers the current one;
`pause` makes the room chat again, and `decide` resumes.

## Decision

**The queue is plugin state.** One queue for each lead in `queueLeads`
(default `cos`), under a known state key. The relay puts each pending card
and each open owner question of that lead in the queue, in place of a card
at once. No model is in the path.

**One decision per question.** A card with more questions gives one
decision for each. The answers collect in the queue state, and the last one
answers the card once: `answerQuestions` in Paperclip v2026.1117.0 resolves
the whole card in one call (`normalizeQuestionAnswers` checks each required
question, and the call sets the card to `answered`), so a partial answer is
not possible.

**The plugin parses each answer.** Hermes sends the raw text with the
decision id. Numbers are options (more than one only for multi-select);
other text is own words when the question allows them. An answer that does
not fit is refused as `bad_answer`, and the queue does not move.

**Hermes knows the mode from messages, not from a poll.** A decision card
marks the room active with its decision id; `queue_state` marks every
change (started, resumed, paused, waiting, done, empty). Hermes keeps it in
its state file.

**Modes.** `idle` starts by itself on a new decision; `paused` waits for
`decide` and announces new decisions once; `active` sends one decision at a
time. A pause holds until the next `decide`; that is the meaning of "a
queue that was never paused".

**One lock for each queue in the worker.** Webhook messages and Paperclip
events can change a queue at the same time; a promise chain for each lead
runs them one at a time, and the state is saved after each change.

**The tap path stays.** A decision card is also recorded as a sent card, so
a keycap tap on it, or a `card_resolved` for it from the reconcile job,
works as before. A decision resolved anywhere else is dropped from the queue.

## Alternatives considered

- **A new room "Paperclip: Decisions".** The owner chose the CoS room.
- **The CoS asks one question at a time.** It costs run tokens, and a model
  in the path is not deterministic.
- **Answer each question of a split card at once.** The service has no
  partial answer.
- **Hermes parses the answer.** Hermes does not have the option ids or the
  rules of the question; the plugin reads them from Paperclip each time.

## Consequences

- Hermes and its intake must speak contract v1.3 (`queue_state`) before the
  plugin release.
- While a queue is active, the owner cannot chat with the CoS in the room
  without `pause`. A new decision in an idle room makes the room active; the
  card says so.
- The answers of a split card are only in the queue state until the last
  answer. A card that is cancelled in between loses them.
- The answer to a card is saved as an intent before the card write. When
  the write works and a later step fails, the next sync of the card writes
  the missing `Owner answer:` comment once and sends `card_resolved`, but
  only when the card holds that answer (for a confirmation, also the same
  reject reason). The comment step is keyed on the decision, so a recovery
  and a retry of Hermes write one comment.
- The message counter of a queue is saved before each send, so a failure
  after a send never makes a later message reuse its delivery id.
- Only an active queue takes answers. In a paused or idle room no answer
  counts, also not a tap on the decision card.
- On upgrade, the cards and owner questions that are open already go into
  the queue and come again as decisions. This is expected.
