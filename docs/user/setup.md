# Setup

Connecting one Linear workspace to one Paperclip company.

## Linear

Create an OAuth application (Linear → Settings → API → OAuth applications):

- Scopes: `read`, `write`, `app:assignable`, `app:mentionable`.
- Turn on client credentials, so agents can use an app token (ADR 0007).
- Webhooks: agent session events, issues, and comments, sent to
  `https://<paperclip host>/api/plugins/ryanjdillon.paperclip-linear/webhooks/linear`.
  Paperclip must be reachable from the internet at that address. The plugin
  acts on agent session events and on new comments. Without comment events,
  people's comments outside the agent session thread do not reach the
  agents. It acts on an issue event only when the issue's state changed and
  `ownerQueue` is set, to close owner items (ADR 0009). It answers other
  issue events and comment edits at once and does nothing with them.
- Agents get only the app's token (below). Do not give an agent a Linear API
  key or OAuth token of a person: its comments then come back as that
  person's comments and wake the agent again.

Keep the client id, client secret, and webhook signing secret in Paperclip's
secret store.

The plugin keeps the webhook signing secret in memory for up to 5 minutes.
If you rotate the secret behind the same secret reference, the old secret
stays valid until that time ends. After a leak, make the change take effect
at once: save the plugin configuration again, or restart Paperclip. Either
step clears the cached secret.

## Paperclip

Run the image `ghcr.io/ryanjdillon/paperclip-linear`, pinned by digest. It is
the official Paperclip image with the plugin at
`/opt/paperclip-plugins/paperclip-linear`. Paperclip's automatic install
covers only its own bundled plugins, so register this one once from that
path; the registration persists, and later images replace the code at the
same path, loaded on restart:

```bash
paperclipai plugin install /opt/paperclip-plugins/paperclip-linear
```

(Unverified: whether the CLI must run inside the container or can point at
the server from outside; the path must be readable by the server.)

The image also holds the SSH sandbox provider at
`/opt/paperclip-plugins/sandbox-ssh` (source:
[`paperclip-image/sandbox-ssh`](https://github.com/ryanjdillon/paperclip-image/tree/main/sandbox-ssh)).
It is not part of this plugin. Install it from that path in the same way
only if you use sandbox environments over SSH.

Then set the paperclip-linear configuration for the company:

| Field | Meaning |
| --- | --- |
| `linearOrganizationId` | The Linear workspace id; deliveries from other workspaces are ignored |
| `webhookSecret` | Secret reference to the webhook signing secret |
| `linearClientId` | The OAuth app's client id |
| `linearClientSecret` | Secret reference to the OAuth app's client secret; the plugin uses it to mint its own app token |
| `mode` | `observe` (log only, the default) or `act` |
| `routing.leads` | Lead agents by name: each a Paperclip project and agent id |
| `routing.projects` | Linear project id to lead name |
| `states` | Optional Linear workflow state ids: `started`, `inReview`, `done`; linked issues move only to states listed here, and only when the issue is in the team of that state. An issue in another team, sub-teams included, keeps its state and gets only the activity |
| `closeOnDone` | Whether a finished Paperclip task moves the Linear issue to `states.done` (default false) |
| `paperclipUrl` | Optional base URL of the Paperclip UI, used in links from Linear (the private tailnet address is fine) |
| `ownerQueue` | Optional. When set, Paperclip issues that agents create and assign to you go to Linear as owner items (below). Leave it out, or empty, to keep this off |
| `ownerQueue.teamId` | The Linear team id that owner items are created in (required) |
| `ownerQueue.assigneeLinearUserId` | Your Linear user id (required). Owner items are assigned to this user, and only comments by this user wake an agent |
| `ownerQueue.paperclipUserId` | Your Paperclip user id (required). Only issues assigned to this user are owner items |
| `ownerQueue.answerActorIds` | Optional list of Paperclip actor ids whose comments on an owner item are your answers, for example a relay that answers for you. A person's comment is an answer without it. Empty by default |
| `ownerQueue.labelId`, `ownerQueue.labelName` | Optional label for owner items, by id or by name (a team label wins over a workspace label); give one, not both |
| `mirrorTeams` | Optional. Linear teams that agents may file issues in with a `linear:<TEAM>` label ([below](#teams-for-agent-issues)). Leave it out, or empty, to keep this off |

Saving the configuration records which company the Linear workspace belongs
to. A delivery whose signature does not match, that is more than a minute
old, or that repeats an earlier delivery id is dropped without retry.

### Owner queue

Example:

```json
{
  "ownerQueue": {
    "teamId": "<Linear team id>",
    "assigneeLinearUserId": "<your Linear user id>",
    "labelName": "owner-question",
    "paperclipUserId": "<your Paperclip user id>"
  }
}
```

The plugin needs the `agents.invoke` capability for owner items; approve it
when Paperclip asks after the upgrade. The capability can start any company
agent with any prompt. The plugin uses it only to wake the agent that
created an owner item, after your comment, with a fixed prompt. Owner items
copy agent-written descriptions to Linear: do not turn the queue on for a
company whose agents put secrets in issue descriptions. In `observe` mode
it only logs the owner items it would create. When you turn it on in `act`
mode, the reconcile job creates the Linear issues of the open owner items,
at most 50 in each 5-minute run. ADR 0009 has the details.

If creates fail, the log shows "Could not create a mirrored issue in Linear"
with the rule and the Paperclip issue id. After 3 failures for one item, the plugin tries
it only once a day. A wrong `teamId`, `assigneeLinearUserId`, or label is
the usual cause: fix the config and save it. Saving starts the count again,
so the next 5-minute run tries all pending items. Linear's rate limit does
not count as a failure.

### Teams for agent issues

Agents can file an issue in a Linear team: they put the label
`linear:<TEAM>` on a Paperclip issue that they create, and leave it
unassigned. Only the teams in `mirrorTeams` take such issues (ADR 0010).
Example:

```json
{
  "mirrorTeams": {
    "BRY": { "teamId": "<Linear team id of BRY>", "labelName": "agent" },
    "BUS": { "teamId": "<Linear team id of BUS>" }
  }
}
```

| Field | Meaning |
| --- | --- |
| key | The team key in the label, letters and digits, compared in upper case |
| `teamId` | The Linear team id (required) |
| `labelId`, `labelName` | Optional label for the issues, by id or by name; give one, not both |

Creates, limits, and failures work as for owner items, and share the same
50-a-run limit. The issues copy agent-written descriptions to Linear, as
owner items do. An issue that names a team outside `mirrorTeams`, or two
teams, is skipped and logged once. If you take a team out of `mirrorTeams`,
its issues that Linear has not confirmed wait until you put it back.

## Agents in Linear

Agents create and update Linear issues through Paperclip's built-in Linear
connection, authenticated as the same Linear app (ADR 0007):

1. Mint a client-credentials token (the OAuth app must allow client
   credentials):
   `POST https://api.linear.app/oauth/token` with
   `grant_type=client_credentials` and
   `scope=read,write,app:assignable,app:mentionable`, authenticated with the
   client id and secret. Every token for this app must ask for exactly these
   scopes: a token with another scope set removes `app:assignable` from the
   app in the whole workspace, and then nobody can delegate issues to it
   (DIL-864).
2. In Paperclip, add the Linear connection with the **API key** method and
   paste the token. Note the id of the secret it is stored in.
3. Bind the agents that need Linear to a tool profile; start Linear writes at
   "require approval" and allow them per agent once trusted.

The token lasts 30 days and cannot be refreshed, so a scheduled job replaces
it. The image includes the job's script:

```bash
node /opt/paperclip-plugins/paperclip-linear/dist/rotate.js
```

Run it weekly (a Kubernetes CronJob with the same image works) with:

| Variable | Value |
| --- | --- |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` | The OAuth app's credentials |
| `PAPERCLIP_URL` | Paperclip's base URL; the in-cluster service address is fine |
| `PAPERCLIP_API_KEY` | A board API key created for this job |
| `PAPERCLIP_SECRET_ID` | The secret behind the Linear connection's key |

A board API key acts as the user who created it, with that user's full board
rights; Paperclip has no narrower scope. Create a dedicated, named key with an
explicit expiry (`POST /api/board-api-keys` with `name` and `expiresAt`, for
example a year out; the default is 30 days), keep it only in the job's secret,
and renew it before it expires.
