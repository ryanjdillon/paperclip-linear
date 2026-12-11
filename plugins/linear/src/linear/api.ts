/** The subset of `fetch` the Linear client needs, so tests can supply a fake. */
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
}>;

export const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
/**
 * Every token minted for this app, here and by the agents' rotation job, must
 * ask for exactly these scopes. A token minted with another scope set drops
 * `app:assignable` for the app in the whole workspace, so people can no longer
 * delegate issues to it (DIL-864).
 */
export const APP_SCOPES = "read,write,app:assignable,app:mentionable";

/** Renew a token this long before Linear says it expires. */
const RENEW_EARLY_MS = 24 * 60 * 60 * 1000;

export class LinearError extends Error {
  constructor(
    message: string,
    /**
     * Linear refused the call for its rate limit (HTTP 429 or the error code
     * RATELIMITED). The call can work later, so callers do not count it as a
     * failure of the request itself.
     */
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

/**
 * App-actor tokens from Linear's client-credentials grant (ADR 0007): no user,
 * no seat, valid 30 days, no refresh token. Cached until shortly before expiry
 * and replaced after a 401.
 */
export class AppTokenSource {
  private token?: { value: string; renewAt: number };

  constructor(
    private readonly fetch: Fetch,
    private readonly clientId: string,
    /** The client secret, or a resolver called at each mint so the value is not kept. */
    private readonly clientSecret: string | (() => Promise<string>),
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string> {
    if (this.token && this.now() < this.token.renewAt) return this.token.value;
    const secret = typeof this.clientSecret === "string" ? this.clientSecret : await this.clientSecret();
    const basic = Buffer.from(`${this.clientId}:${secret}`).toString("base64");
    const response = await this.fetch(LINEAR_TOKEN_URL, {
      method: "POST",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: APP_SCOPES }).toString(),
    });
    if (!response.ok) throw new LinearError(`Linear token request failed with ${response.status}`);
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new LinearError("Linear token response had no access_token");
    const lifetimeMs = (body.expires_in ?? 30 * 24 * 60 * 60) * 1000;
    this.token = { value: body.access_token, renewAt: this.now() + Math.max(lifetimeMs - RENEW_EARLY_MS, 0) };
    return this.token.value;
  }

  invalidate(): void {
    this.token = undefined;
  }
}

/** A minimal Linear GraphQL client acting as the app. */
export class LinearApi {
  constructor(
    private readonly fetch: Fetch,
    private readonly tokens: AppTokenSource,
  ) {}

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.fetch(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${await this.tokens.get()}`, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
      if (response.status === 401 && attempt === 0) {
        this.tokens.invalidate();
        continue;
      }
      const body = (await response.json().catch(() => ({}))) as {
        data?: T;
        errors?: Array<{ message: string; extensions?: { code?: string } }>;
      };
      if (!response.ok || body.errors?.length) {
        const rateLimited = response.status === 429 || (body.errors ?? []).some((e) => e.extensions?.code === "RATELIMITED");
        throw new LinearError(
          `Linear GraphQL failed: ${body.errors?.map((e) => e.message).join("; ") ?? response.status}`,
          rateLimited,
        );
      }
      return body.data as T;
    }
    throw new LinearError("Linear rejected a fresh app token");
  }

  /** Post an activity to an agent session (thought, elicitation, response, error). */
  async postActivity(
    agentSessionId: string,
    type: "thought" | "elicitation" | "response" | "error",
    body: string,
    ephemeral = false,
  ): Promise<void> {
    await this.graphql(
      `mutation PostActivity($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }`,
      { input: { agentSessionId, content: { type, body }, ...(ephemeral ? { ephemeral } : {}) } },
    );
  }

  /** Attach links (pull requests) to an agent session. */
  async addExternalUrls(agentSessionId: string, urls: Array<{ label: string; url: string }>): Promise<void> {
    await this.graphql(
      `mutation AddUrls($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }`,
      { id: agentSessionId, input: { addedExternalUrls: urls } },
    );
  }

  /** The issue's workflow state type: triage, backlog, unstarted, started, completed, or canceled. */
  async issueStateType(id: string): Promise<string | null> {
    const data = await this.graphql<{ issue: { state?: { type?: string } | null } | null }>(
      `query IssueState($id: String!) { issue(id: $id) { state { type } } }`,
      { id },
    );
    return data.issue?.state?.type ?? null;
  }

  /**
   * Move an issue to a workflow state. A state belongs to one team, so the
   * move is skipped when the issue is in another team, sub-teams included, or
   * when Linear gives no team for the issue or the state.
   */
  async setIssueState(issueId: string, stateId: string): Promise<StateMove> {
    const teams = await this.graphql<{
      issue: { team?: { id: string } | null } | null;
      workflowState: { team?: { id: string } | null } | null;
    }>(
      `query StateTeams($issue: String!, $state: String!) { issue(id: $issue) { team { id } } workflowState(id: $state) { team { id } } }`,
      { issue: issueId, state: stateId },
    );
    const issueTeamId = teams.issue?.team?.id;
    const stateTeamId = teams.workflowState?.team?.id;
    if (!issueTeamId || !stateTeamId) return { reason: "missing" };
    if (issueTeamId !== stateTeamId) return { reason: "other-team", issueTeamId, stateTeamId };
    await this.graphql(
      `mutation SetState($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
      { id: issueId, input: { stateId } },
    );
    return { reason: "moved" };
  }

  /**
   * The app's newest agent sessions, sorted newest first. The schema says
   * `first` gives the newest first; the sort keeps the result correct if that
   * changes. `agentSessions` has no filter argument and can return sessions
   * of other apps, so the result keeps only sessions whose app user is the
   * token's viewer: with `actor=app`, the viewer is the app user.
   */
  async appAgentSessions(first: number): Promise<AppAgentSession[]> {
    const data = await this.graphql<{ viewer: { id: string }; agentSessions: { nodes: RawAgentSession[] } }>(
      `query AppAgentSessions($first: Int!) { viewer { id } agentSessions(first: $first, orderBy: createdAt) { nodes { id createdAt status dismissedAt appUser { id } creator { id } issue { id state { type } delegate { id } } } } }`,
      { first },
    );
    const appUserId = data.viewer.id;
    return data.agentSessions.nodes
      .filter((n) => n.appUser?.id === appUserId)
      .map((n) => ({
        id: n.id,
        createdAt: Date.parse(n.createdAt),
        status: n.status,
        dismissed: n.dismissedAt != null,
        creatorId: n.creator?.id ?? null,
        issueId: n.issue?.id ?? null,
        issueStateType: n.issue?.state?.type ?? null,
        delegatedToApp: n.issue?.delegate?.id === appUserId,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * One comment, with the fields that tell who wrote it and whether it is in
   * an agent session thread of this app. With `actor=app`, the viewer is the
   * app user.
   */
  async comment(id: string): Promise<LinearComment> {
    const data = await this.graphql<{ viewer: { id: string }; comment: RawComment }>(
      `query Comment($id: String!) { viewer { id } comment(id: $id) { id body url issueId user { id name displayName app guest } botActor { name } agentSession { appUser { id } } parent { agentSession { appUser { id } } } } }`,
      { id },
    );
    const raw = data.comment;
    const appUserId = data.viewer.id;
    const sessionApps = [raw.agentSession?.appUser?.id, raw.parent?.agentSession?.appUser?.id];
    return {
      id: raw.id,
      body: raw.body,
      url: raw.url,
      issueId: raw.issueId ?? null,
      author: raw.user
        ? { id: raw.user.id, name: raw.user.displayName || raw.user.name, app: raw.user.app, guest: raw.user.guest === true }
        : null,
      bot: raw.botActor != null,
      byApp: raw.user?.id === appUserId,
      inAppSessionThread: sessionApps.includes(appUserId),
    };
  }

  /** The issue fields routing and the Paperclip task need. */
  async issue(id: string): Promise<LinearIssue> {
    const data = await this.graphql<{ issue: RawIssue }>(
      `query Issue($id: String!) { issue(id: $id) { id identifier title description url project { id } labels { nodes { name } } } }`,
      { id },
    );
    const raw = data.issue;
    return {
      id: raw.id,
      identifier: raw.identifier,
      title: raw.title,
      description: raw.description ?? "",
      url: raw.url,
      projectId: raw.project?.id ?? null,
      labels: raw.labels?.nodes.map((n) => n.name) ?? [],
    };
  }

  /**
   * Create an issue as the app. The caller gives the issue id, so a retry
   * with the same id cannot make a second issue (ADR 0009, ADR 0010). A
   * `parentId` makes it a sub-issue of that issue.
   */
  async createIssue(input: {
    id: string;
    teamId: string;
    title: string;
    description: string;
    assigneeId?: string;
    labelIds?: string[];
    parentId?: string;
  }): Promise<LinearIssueRef> {
    const data = await this.graphql<{ issueCreate: { success: boolean; issue: RawIssueRef | null } }>(
      `mutation CreateOwnerIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url state { type } } } }`,
      { input },
    );
    const issue = data.issueCreate.issue;
    if (!data.issueCreate.success || !issue) throw new LinearError("Linear did not create the issue");
    return issueRef(issue);
  }

  /**
   * The issues among `ids` that exist, with their state type. Linear leaves
   * out archived issues. One call reads up to 50 ids.
   */
  async issueRefs(ids: string[]): Promise<Map<string, LinearIssueRef>> {
    const found = new Map<string, LinearIssueRef>();
    for (let i = 0; i < ids.length; i += 50) {
      const page = ids.slice(i, i + 50);
      const data = await this.graphql<{ issues: { nodes: RawIssueRef[] } }>(
        `query OwnerIssues($ids: [ID!], $first: Int!) { issues(filter: { id: { in: $ids } }, first: $first) { nodes { id identifier url state { type } } } }`,
        { ids: page, first: page.length },
      );
      for (const node of data.issues.nodes) found.set(node.id, issueRef(node));
    }
    return found;
  }

  /** The first workflow state of a type (for example completed) in a team, or null. */
  async teamStateId(teamId: string, type: "completed" | "canceled"): Promise<string | null> {
    const data = await this.graphql<{ workflowStates: { nodes: Array<{ id: string; position: number }> } }>(
      `query TeamStates($team: ID!, $type: String!) { workflowStates(filter: { team: { id: { eq: $team } }, type: { eq: $type } }) { nodes { id position } } }`,
      { team: teamId, type },
    );
    const states = [...data.workflowStates.nodes].sort((a, b) => a.position - b.position);
    return states[0]?.id ?? null;
  }

  /**
   * The id of the label with this name, case ignored, in the team or in the
   * workspace. A team label wins over a workspace label. Null when none.
   */
  async labelIdByName(teamId: string, name: string): Promise<string | null> {
    const data = await this.graphql<{ issueLabels: { nodes: Array<{ id: string; team?: { id: string } | null }> } }>(
      `query LabelByName($name: String!) { issueLabels(filter: { name: { eqIgnoreCase: $name } }) { nodes { id team { id } } } }`,
      { name },
    );
    const nodes = data.issueLabels.nodes;
    return (nodes.find((n) => n.team?.id === teamId) ?? nodes.find((n) => !n.team))?.id ?? null;
  }

  /** Add a comment to an issue as the app. */
  async createComment(issueId: string, body: string): Promise<void> {
    await this.graphql(
      `mutation CreateComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
      { input: { issueId, body } },
    );
  }
}

/** The result of a state move: moved, skipped for another team, or skipped for a missing team. */
export type StateMove =
  | { reason: "moved" }
  | { reason: "other-team"; issueTeamId: string; stateTeamId: string }
  | { reason: "missing" };

interface RawAgentSession {
  id: string;
  createdAt: string;
  status: string;
  dismissedAt?: string | null;
  appUser?: { id: string } | null;
  creator?: { id: string } | null;
  issue?: { id: string; state?: { type?: string } | null; delegate?: { id: string } | null } | null;
}

/** One of the app's agent sessions, as reconcile needs it. */
export interface AppAgentSession {
  id: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
  /** pending, active, stopping, awaitingInput, complete, error, or stale. */
  status: string;
  dismissed: boolean;
  creatorId: string | null;
  issueId: string | null;
  /** The issue's workflow state type, for example completed or canceled. */
  issueStateType: string | null;
  /** The issue's delegate is this app. */
  delegatedToApp: boolean;
}

interface RawComment {
  id: string;
  body: string;
  url: string;
  issueId?: string | null;
  user?: { id: string; name: string; displayName?: string | null; app: boolean; guest?: boolean } | null;
  botActor?: { name?: string | null } | null;
  agentSession?: { appUser?: { id: string } | null } | null;
  parent?: { agentSession?: { appUser?: { id: string } | null } | null } | null;
}

/** A Linear comment, as the comment import needs it. */
export interface LinearComment {
  id: string;
  body: string;
  url: string;
  issueId: string | null;
  /** The Linear user who wrote it; null when Linear records no user. */
  author: { id: string; name: string; app: boolean; guest: boolean } | null;
  /** Linear credits a bot (an integration) with the comment. */
  bot: boolean;
  /** The author is this app: the plugin or an agent with the app token wrote it. */
  byApp: boolean;
  /**
   * The comment is the root of, or a reply in, an agent session thread of
   * this app. Linear gives only the earliest session of a comment
   * (`Comment.agentSession`; the schema has no list of sessions), so a later
   * session of this app on the same comment is not seen.
   */
  inAppSessionThread: boolean;
}

interface RawIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  project?: { id: string } | null;
  labels?: { nodes: Array<{ name: string }> };
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  projectId: string | null;
  labels: string[];
}

interface RawIssueRef {
  id: string;
  identifier: string;
  url: string;
  state?: { type?: string } | null;
}

function issueRef(raw: RawIssueRef): LinearIssueRef {
  return { id: raw.id, identifier: raw.identifier, url: raw.url, stateType: raw.state?.type ?? null };
}

/** A Linear issue as the owner queue needs it. */
export interface LinearIssueRef {
  id: string;
  identifier: string;
  url: string;
  /** The workflow state type: triage, backlog, unstarted, started, completed, or canceled. */
  stateType: string | null;
}
