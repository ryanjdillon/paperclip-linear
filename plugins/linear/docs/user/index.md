# User docs

How the plugin behaves for someone working in Linear and Paperclip.

- [Setup](setup.md): connecting a Linear workspace to a Paperclip company.

## Getting work to an agent

Delegate a Linear issue to the plugin's Linear agent. The plugin replies in
the issue's agent session within seconds, creates the linked Paperclip task,
and wakes the agent the task is routed to.

## Comments from Linear

A comment that a person adds on a delegated Linear issue goes to the linked
Paperclip task as a comment, and wakes the agent. Any member or guest of the
workspace who can see the issue reaches the agent this way. The comment
starts with the author's Linear name, the author's Linear user id, whether
the author delegated the issue, and a link to the comment in Linear, for
example:

```text
ryan (delegated this issue; linear:<user id>) commented in Linear (<url>):
kim (workspace member, not the delegator; linear:<user id>) commented in Linear (<url>):
```

These comments do not go to Paperclip:

- comments by the plugin's Linear app, which agents also write as;
- comments by other apps and bots;
- replies in the agent session thread. The plugin sends these as follow-ups
  instead;
- edits and deletions of a comment;
- comments on an issue with no Paperclip task, for example while the plugin
  waits for you to name a lead.

The agent is woken for a task in any status except `backlog`, `done`, and
`cancelled`; `blocked` and `in_review` tasks are woken. Paperclip also
refuses a wake for a task with an open blocker, or when the agent's budget
is used up. In these cases the comment is added and the agent is not woken.
Comments wake one task at most 6 times in an hour. Later comments in that
hour are added without a wake, and the plugin logs a warning.

Give agents only the Linear app's token, never a Linear credential of a
person. A comment written with a person's credential comes back as that
person's comment and wakes the agent again.

In `observe` mode nothing is added.

## Owner items

When `ownerQueue` is set ([setup](setup.md#owner-queue)), a Paperclip issue
that an agent assigns to you appears in Linear: a decision, a proposal, a
funding call, or a report. Company agents cannot write to Linear, so the
plugin does it for them (ADR 0009).

- The Linear issue is in the configured team, assigned to you, with the
  configured label. Its title starts with the Paperclip identifier, for
  example `PCL-102: Approve the Q1 budget`. Its description is the Paperclip
  description and a link to the Paperclip issue.
- Comment on the Linear issue to answer. Your comment goes to the Paperclip
  issue, and the agent that created the issue is woken. Your comment counts
  also when you write it through a tool with your own API key. The comment
  wake limit applies (6 an hour for each issue). Comments by other people
  are added to the Paperclip issue with their role, and do not wake the
  agent.
- Complete or cancel the Linear issue, and the Paperclip issue becomes
  `done` or `cancelled`. When the Paperclip issue is done or cancelled, the
  Linear issue moves to the team's completed or canceled state.
- If the Paperclip issue goes back to an agent, the Linear issue stays open,
  and the plugin comments once that it no longer waits for you. Close it if
  you do not need it.
- Issues that came from Linear, issues assigned to an agent or to another
  person, issues that you created, and closed issues are not owner items. Later edits of the Paperclip title or
  description do not go to Linear.
- An agent's comment on the Paperclip issue goes to the Linear issue, after
  the line "From the Paperclip agent:" (ADR 0010).
- Your answer in Paperclip goes there too, after the line "Owner answer (in
  Paperclip):": your own comment, or one by an actor in
  `ownerQueue.answerActorIds` (for example a relay that answers for you).
  Other people's Paperclip comments stay in Paperclip.
  It does not wake anyone. An answer to a question card goes to Linear only
  when it is also written as a comment, because Paperclip sends no event
  for a card answer.
- After a close on either side, or after the issue went back to an agent,
  these comments stay in Paperclip.

## Issues that agents file in a team

When `mirrorTeams` is set ([setup](setup.md#teams-for-agent-issues)), an
agent can file an issue in a Linear team. It creates a Paperclip issue with
the label `linear:<TEAM>`, for example `linear:BRY`, and leaves it
unassigned (ADR 0010).

- The Linear issue is in that team, with no assignee and the team's
  configured label. Its title and description are as for owner items.
- When the agent works under a task that came from Linear, the new issue is
  a sub-issue of that task's Linear issue. You see the follow-up work under
  the issue that asked for it.
- Comment on the Linear issue to answer. Your comment goes to the Paperclip
  issue and wakes the agent that created it, as for owner items. Comments by
  other people are added without a wake.
- Complete or cancel either side, and the other side closes.
- An agent's comment on the Paperclip issue goes to the Linear issue, as for
  owner items, until the issue is closed on either side.
- A team that is not in `mirrorTeams` is refused: the plugin logs it, and no
  Linear issue is made.

## Routing

The plugin picks the Paperclip project and lead agent for an issue in this
order:

1. **Label.** A `lead:<name>` label routes to the lead agent named in the
   plugin's configuration.
2. **Linear project.** The configuration maps each Linear project to a
   Paperclip project and its lead agent.
3. **Nobody.** If neither matches, the plugin asks in the agent session which
   lead should take it, and waits.

The lead agent may delegate further inside Paperclip.

## What shows up in Linear

| In Paperclip | In Linear |
| --- | --- |
| An agent starts work | A "working" activity; the issue moves to the started state if configured |
| An agent comments | A response activity; people's and the plugin's own comments are not sent |
| An approval or a question for a person | An elicitation in the agent session |
| A run fails | An error activity with a link to Paperclip |
| An agent links a pull request in a comment | The link is attached to the agent session |
| The task moves to review | The issue moves to the review state if configured |
| The task is done | A "finished" response; the issue moves to done only if `closeOnDone` is on |
| An agent assigns an issue to you (with `ownerQueue`) | A new Linear issue assigned to you; see [Owner items](#owner-items) |

Linear keeps title, description, project, priority, and labels. The plugin
changes an issue's workflow state only to the states you configure. A state
belongs to one Linear team. If an issue is in a different team, the plugin
still posts the activity, but it does not change the state of that issue.
Every 5 minutes a reconcile job cancels Paperclip tasks whose Linear issue
was canceled, wakes agents whose first wake failed, and sends agent comments
and completions whose events were missed. It also starts work on an issue
that you delegated in the last 24 hours if its delivery from Linear did not
arrive. Work then starts up to 7 minutes after the delegation.

Work that waits for you never times out. A question to you (which lead, or an
approval) stays in "Needs input" until you reply, and the plugin never posts
over it. For other open tasks the job posts a short status after 20 quiet
minutes, so the session does not go stale. Only a canceled Linear issue ends
the work.

In `observe` mode the plugin writes nothing to Linear, so a session delegated
then shows "Agent didn't start". After you switch to `act`, press Retry on
that session to send it again.
