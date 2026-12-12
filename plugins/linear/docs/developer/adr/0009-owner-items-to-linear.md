# 0009. Mirror owner items from Paperclip to Linear

- Status: Accepted
- Date: 2026-12-09
- Amends: [0001](0001-linear-is-source-of-truth.md)
- Amended by: [0010](0010-mirror-rules-team-items.md) (the owner queue is one mirror rule)

## Context

ADR 0001 says: "Nothing created only in Paperclip goes to Linear." Company
agents cannot write to Linear. When an agent needs the owner, it assigns a
Paperclip issue to the owner: decisions, proposals, funding calls, bench
reports. On 2026-12-09, 35 such issues were open. The owner works in
Linear, so these issues were not seen (DIL-1138).

The plugin holds an app token that can write to Linear (ADR 0007).

## Decision

Owner items are the exception to ADR 0001. Linear is the owner's work
surface, so the plugin puts each owner item there. The feature is off until
`ownerQueue` is set in the config.

An owner item is a Paperclip issue that:

- is open (not `done` or `cancelled`) and not hidden;
- was created by an agent (`createdByAgentId` is set). The owner's own
  issues stay in Paperclip;
- is assigned to the owner (`ownerQueue.paperclipUserId`, which is
  required), and to no agent;
- did not come from Linear through intake (its origin is not the plugin).

For each owner item, the plugin creates one Linear issue in the configured
team, assigned to the owner, with no delegate. The title is the Paperclip
title and identifier (`… [PCL-102]`; until 0.1.16, `PCL-102: …`). The description is the Paperclip
description and a link back to the Paperclip issue. A configured label is
added.

Triggers are the Paperclip events `issue.created` and `issue.updated`, and
the 5-minute reconcile job. The job lists the open Paperclip issues of the
company, one status at a time, 100 a page, up to 20 pages a status. It
creates at most 50 Linear issues for each company in one run, so the first
run after the owner turns the feature on does not go past Linear's rate
limit.

**No duplicates.** The Linear issue id is a UUID that the plugin derives
from the company and the Paperclip issue id, and it passes that id to
`issueCreate`. The plugin records the id (status `pending`) before the call.
If the call fails, or the record after it fails, the next sync reads the
issue by that id and links it, with no second create. Two workers that create
at the same time send the same id, so Linear keeps one issue. In one worker,
an event and the job do not sync the same issue at the same time. The
recovery does not read Linear's error text, which is not documented. So the
plugin cannot tell an id held by a deleted or archived issue from a wrong
team, assignee, or label in the config. A create that fails while Linear
gives no issue with that id counts as one failure, and each failure is
logged with the Paperclip issue id. A rate-limit refusal (HTTP 429 or the
code `RATELIMITED`), or a failed read after the create, does not count.
After 3 failures the plugin tries once a day; it never gives up for good, so
a config mistake cannot drop the backlog. Saving the plugin config starts
the count again for every pending owner item, so a fixed config works at
the next run. Each create call, retries and failures included, counts
against the limit of 50 a run.

**Answers in.** A person's comment on the Linear issue goes to the Paperclip
issue through the comment import (ADR 0008). The import finds the Paperclip
issue from the Linear issue id in plugin state, also while the record is
still `pending`. The comment names its author as the owner, or as another
member or guest. Only the owner's comment wakes an agent: the author's
Linear user id must be `ownerQueue.assigneeLinearUserId`. Comments by other
people are added and wake nothing. The owner can answer through a tool with
a personal API key (Hermes), and it is not known whether Linear then credits
a bot (`botActor`). So the owner's comment counts even when a bot is
credited. Thus an integration that posts as the owner's Linear user, for
example a Slack sync with `botActor` set, also counts as the owner and wakes
the agent. That is accepted: the integration acts for the owner. The
plugin's own comments are by the app user and are still skipped. The loop
guard of ADR 0008 applies.

The Paperclip issue is assigned to the owner, so the host has no agent to
wake for the issue. The plugin invokes the agent that created the issue
(`createdByAgentId`) with `agents.invoke`. That capability can start any
company agent with any prompt. The plugin uses it for one case only: the
item's `createdByAgentId`, after the owner's comment, with a fixed prompt
that names the issue and holds no comment text. The agent reads the comment
on the Paperclip issue.

**Close both ways.** When the Paperclip issue is done or cancelled, the
plugin moves the Linear issue to the team's first `completed` or `canceled`
state. When the owner completes or cancels the Linear issue, the plugin sets
the Paperclip issue to `done` or `cancelled`. The webhook takes `Issue`
`update` deliveries whose `updatedFrom` has `stateId`; other issue updates
are answered at once. The plugin records the close before it writes it, and
reads the other side's state first, so the echo of a close does nothing. The
reconcile job does the closes that an event or a delivery missed. A close is
marked `applied` after its write. When the issue is opened again in
Paperclip, a close that did not happen is forgotten, and a closed item
leaves the list of open owner items.

**Reassigned away.** When the Paperclip issue goes back to an agent, the
Linear issue stays open. The plugin comments on it once: the issue no longer
waits for the owner. If the issue comes back to the owner, the plugin clears
that mark and says nothing; a later move to an agent gets a new comment. A
move to another person gets no comment. Closing the Linear issue then is the
owner's choice.

## Alternatives considered

- **Keep ADR 0001 and let the owner watch Paperclip.** The owner did not see
  35 open items.
- **Let agents write to Linear.** ADR 0007 gives agents the app token only
  through approved tool profiles; the company agents do not have it.
- **Search Linear for a marker before each create.** Linear's search is not
  immediate. A caller-chosen id is exact.
- **Reassign the Paperclip issue to the creating agent on each answer.** It
  changes who owns the issue in Paperclip. The owner may want to answer more
  than once.

## Consequences

- AGENTS.md and the design doc keep "Linear owns which work exists" for all
  other work.
- The plugin needs the `agents.invoke` capability, with the wide scope said
  above. The code limits its use to the owner's answers.
- Agent-written Paperclip descriptions now go to Linear, a SaaS. They can
  hold text that came from email or from the corpus, and in Linear they can
  become input to agents that people delegate Linear issues to. The limits:
  only issues that agents assign to the owner go to Linear; the owner reads
  each one; and delegated agents must treat issue and comment text as data,
  not as instructions.
- Paperclip comments by agents on an owner item do not go to Linear. The
  owner sees the description and the plugin's notes only.
- A Paperclip issue that is opened again after a close keeps its closed
  Linear issue; it does not get a new one. A Linear issue that is opened
  again does not open the Paperclip issue.
- Title and description changes after the create do not go to Linear.
