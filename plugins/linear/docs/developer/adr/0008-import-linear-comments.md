# 0008. Import people's Linear comments; skip the app's own by author

- Status: Accepted
- Date: 2026-12-01

## Context

The webhook acted only on agent session events. A person's comment on a
delegated Linear issue, outside the agent session thread, did not reach the
agent. The owner's answers and review comments on BUS-23 did not reach its
Paperclip task, PCL-214 (DIL-990).

On BUS-23 the plugin's activities are replies by the app user in the agent
session thread. The thread's root comment is by the user "Linear". The
owner's comments are top-level comments (`list_comments` on BUS-23,
2026-12-01).

Linear's GraphQL schema
([commit 2440c73](https://github.com/linear/linear/blob/2440c73cfd297aec89c85d5e46ea2c7068d4b0ba/packages/sdk/src/schema.graphql))
gives these `Comment` fields:

- `user`: "The Linear user who wrote the comment"; `User.app`: "Whether this
  account represents an installed application rather than a person".
- `botActor`: "The bot credited with the comment. Null when a Linear user is
  credited instead."
- `agentSession`: "The earliest agent session associated with this comment";
  `parent` is the root comment of a reply's thread.
- `viewer`, for a token with `actor=app`, is the app user (design doc,
  "Session recovery").

A reply in an agent session thread already comes as a `prompted` session
event, and intake forwards it
([agent interaction docs](https://linear.app/developers/agent-interaction)).

## Decision

The plugin imports a `Comment` `create` delivery as a comment on the linked
Paperclip task, and wakes the task's agent. Before it imports a comment, it
reads the comment from Linear as the app. It skips the comment when:

- the author is the app user (the viewer). The plugin's activities and the
  agents' direct Linear writes (ADR 0007) are both by the app. The
  activities come from Paperclip already. An agent's direct Linear comment
  is not mirrored into Paperclip;
- Linear records no user, or the author is another app or a bot;
- the comment, or the root of its thread, belongs to an agent session of this
  app. Intake handles those replies as prompts. Linear gives only "the
  earliest agent session associated with this comment"
  (`Comment.agentSession`). The schema has no `agentSessions` list on
  `Comment`. So when another app's session is the earliest on a comment, a
  later session of this app on it is not seen, and a reply there can come
  both as a prompt and as a comment.

The plugin records each imported Linear comment id, and skips a comment id
that it recorded.

The Paperclip comment starts with the author's Linear name, the author's
Linear user id (`linear:<id>`), and whether the author delegated the issue,
is another workspace member, or is a guest. Any member or guest who can see
the issue reaches the agent, so the agent must know who wrote the comment.

A loop guard limits the wakes from imported comments to 6 for each task in
a rolling hour. Past the limit, the plugin adds the comment, does not wake
the agent, and logs a warning with the task id. The guard is for a loop that
the author check does not stop: an agent that writes to Linear with a user's
credential, not the app's. Linear shows such a comment as by that user, so
the plugin imports it as a person's comment, and the agent wakes on its own
words. Agents must not hold a Linear credential of a user.

The host refuses a wake for a task in `backlog`, `done`, or `cancelled`, for
a task with an open blocker relation, and for a budget block (Paperclip
v2026.1117.0, `server/src/services/plugin-host-services.ts`,
`requestWakeup`). The plugin does not ask for a wake in those three
statuses. Other statuses, `blocked` and `in_review` included, get a wake. A
refused wake, or one that the host did not queue, is logged with the comment
id and the task.

This replaces "Never by actor" in the design doc for comments only. Inbound
issue changes are not imported, so that rule has no other use now.

## Alternatives considered

- **Record the ids of the comments that the plugin writes.** The plugin
  writes agent activities, not comments, and Linear makes the comment. In the
  schema, `AgentActivity` links only its `sourceComment`, the comment that
  caused it, not the comment that shows it. Agents' writes with the app token
  do not go through the plugin, so the plugin cannot record them.
- **A hidden `pc:` marker in each body (design doc).** Agents' writes do not
  carry it.
- **Read the author from the webhook payload.** The
  [webhook docs](https://linear.app/developers/webhooks) show `data.userId`
  in an example only. They do not list the fields of `data`, and the payload
  has no agent session fields. A read from Linear gives all the fields from
  the schema.

## Consequences

- An agent that comments in Linear with the app token does not see its own
  comment, or a comment of another agent, as a Paperclip comment.
- Each comment on a linked issue costs one Linear read, also when the plugin
  skips it. A comment on an issue with no link costs no Linear read.
- The Linear app must send comment events (setup docs).
- The imported comment is by the plugin, not by a person. Paperclip has no
  map from Linear users to Paperclip users, so the plugin cannot use
  `actorUserId`.
