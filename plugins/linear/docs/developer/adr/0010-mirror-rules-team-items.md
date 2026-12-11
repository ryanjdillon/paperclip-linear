# 0010. Mirror rules: agents file issues in a Linear team with a label

- Status: Accepted
- Date: 2026-12-11
- Amends: [0001](0001-linear-is-source-of-truth.md), [0009](0009-owner-items-to-linear.md)

## Context

Agents find work that belongs in Linear, but they cannot write there. On
2026-12-05 the Brygge crypto watch drafted three follow-up issues for the
BRY team. The run had no Linear connection, so the owner filed them by hand
(DIL-1134). The Chief of Staff's chat (DIL-1144) needs the same path for the
work it creates.

ADR 0009 already mirrors one kind of agent issue, owner items, with the
plugin's app token. It has no duplicates, a per-run create limit, a backoff,
and a close on either side. An agent tool that creates Linear issues
(ADR 0004, ADR 0007) needs an agent credential and the runtime tools, which
the runner cannot reach (DIL-1140, deferred).

The owner chose, on 2026-12-11, an opt-in team label over "all descendants
of a task from Linear". Mirroring every descendant would also put the
team's internal sub-tasks, such as review rounds and hand-offs, on the
owner's board.

## Decision

The owner queue becomes one **mirror rule** of an engine. A rule says which
Paperclip issues get a Linear issue and where it goes: a team, an
assignee, a label, and a parent. The first rule that matches wins. The
engine does what ADR 0009 describes for every rule: the id chosen before the
create, the create limit and backoff, the close on either side, and the
comment import. A record keeps the rule that made it, so an issue never
gets a second Linear issue from another rule.

A second rule, the **team rule**, takes a Paperclip issue that:

- is open and not hidden;
- was created by an agent (`createdByAgentId` is set);
- did not come from Linear through intake;
- is assigned to no one, person or agent;
- has the label `linear:<TEAM>`, and `<TEAM>` is a key of `mirrorTeams` in
  the config. An issue with two such labels, or a key that is not in the
  config, does not match: it is not synced, and the plugin logs it once
  (`mirror-warned:<issue id>`).

A pending record whose team left `mirrorTeams` waits with no Linear call,
and the plugin logs it once. The record stays, because an earlier create
may have reached Linear; the next sync after the team is back checks it.
Every sync in the reconcile job that calls Linear counts against the
50-a-run limit: creates, checks of pending records, closes, and notes.

Its Linear issue goes to that team, with no assignee and the team's
configured label. When an ancestor of the issue, within 10 parents, came
from Linear (an intake task) or is mirrored already, the Linear issue is a
sub-issue of that ancestor's Linear issue. When the nearest such ancestor
will be mirrored but has no Linear issue yet (its record is pending, or it
has no record), the child waits, and a later run creates it as a sub-issue.
The wait ends 24 hours (the create backoff) after the ancestor's record, or
after the ancestor's creation when it has no record. Then the walk passes
over that ancestor to the next one, so a create that keeps failing does not
hold the child for ever. The Linear id comes from another
seed than the owner rule's.

A comment by the owner (`ownerQueue.assigneeLinearUserId`) on a team
item wakes the agent that created it, as on an owner item. Other people's
comments are added without a wake. Without `ownerQueue`, no comment on a
team item wakes an agent.

The label is the agent's only step. It needs no Linear credential, and it
works from the runner today.

**Label names.** The plugin SDK types mark `labels` on `Issue` as optional.
The host returns them, with names, from both `issues.get` and `issues.list`:
Paperclip `v2026.1117.0`, `server/src/services/issues.ts`,
`withIssueLabels`, which `getIssueByUuid` and the list query call. So the
rule reads the label names on the issue and needs no label lookup. An issue
without `labels` has no team label.

**Agent comments.** An agent's comment on a mirrored issue, of any rule,
goes to its Linear issue as a comment by the app, after the line "From the
Paperclip agent:". The plugin records the outbound key
`mirror-comment:<Paperclip comment id>` before the call, so a repeated event
posts once. Only comments with `actorType: agent` go out. The comments that
the import adds are the plugin's, and a person's Paperclip comment stays in
Paperclip, as for intake tasks. The import skips the app's comments
(ADR 0008), so a posted comment does not come back. A comment on a mirror
that Linear has not confirmed stays in Paperclip, and the reconcile job does
not send it later. A mirror that is closed on either side, or an owner item
that went back to an agent, gets no more agent comments.

**The owner's answers (amendment, 2026-12-11).** On an owner item, the
owner's answer given in Paperclip also goes to Linear, after the line "Owner
answer (in Paperclip):", so the Linear issue shows the question and the
answer. An answer is a comment by the owner (`actorType: user` and the
actor id is `ownerQueue.paperclipUserId`), or by an actor whose id is in
`ownerQueue.answerActorIds` (empty by default). Other people's comments stay
in Paperclip. An event without a comment id is skipped, so a comment is
never matched to another actor's newer comment. The list
is for a relay that answers for the owner with its own key; its actor type is
not fixed. The list comes before the agent rule: a listed actor that
comments as an agent is posted once, as an answer. Both kinds use the same
outbound key, so one comment is posted once at most.

- A comment that the import added is never sent, whatever its actor: its
  first line has the import's shape (`isImportedCommentBody`). The import's
  own actor is the plugin, with a per-install id that the worker does not
  know, so the text is the guard.
- Answers are for owner items only. A team issue is agent work, and people
  discuss it in Linear, so a person's Paperclip comment on it stays there.
- The pending, closed and moved-away rules of agent comments apply.
- An answer to a question card (`/interactions/:id/respond`) sends no
  plugin event in Paperclip v2026.1117.0. The route logs the activity
  `issue.thread_interaction_answered` (`server/src/routes/issues.ts`
  18420-18446), and the activity log sends a plugin event only for an action
  in `PLUGIN_EVENT_TYPES` or its own map (`server/src/services/activity-log.ts`
  19-33, 45-47). That action is in neither, and the answer adds no comment.
  So a card answer reaches Linear only when someone also writes it as a
  comment.

## Alternatives considered

- **An agent tool that creates Linear issues.** Needs an agent credential
  and the runtime tools; the runner cannot reach them (DIL-1140).
- **Every descendant of a task from Linear.** No step for the agent, but it
  mirrors internal sub-tasks too.
- **A label with no team.** Every issue would go to one team; the crypto
  watch files in BRY, other watches in BUS.

## Consequences

- ADR 0001's exception grows: owner items, and issues that agents label for
  a team in the allowlist.
- An agent can put an issue on any allowed team's board. The allowlist is
  the control; an agent cannot name a team outside it.
- Edits of the Paperclip title or description after the create do not go to
  Linear. Agent comments do, for both rules; before this record, agents'
  comments on owner items stayed in Paperclip. The owner's Paperclip
  comments on owner items go too; question-card answers do not, until
  Paperclip sends an event for them.
- To be confirmed by a live run: that Linear takes a parent in another team
  (for example a BRY issue under a BUS task). If it refuses, the create
  fails and backs off like any failed create, and the log names the rule.
