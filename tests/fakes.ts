import { expect } from "vitest";
import type { Issue } from "@paperclipai/plugin-sdk";
import type { LinearConfig } from "../src/config.js";
import { AppTokenSource, LinearApi, LINEAR_GRAPHQL_URL, LINEAR_TOKEN_URL, type Fetch } from "../src/linear/api.js";

export const companyId = "company-1";

export function config(mode: LinearConfig["mode"] = "act", extra: Partial<LinearConfig> = {}): LinearConfig {
  return {
    linearOrganizationId: "org-1",
    webhookSecret: { type: "secret_ref", secretId: "s1" },
    linearClientId: "client-1",
    linearClientSecret: { type: "secret_ref", secretId: "s2" },
    mode,
    routing: {
      leads: { delivery: { paperclipProjectId: "proj-delivery", agentId: "agent-delivery" } },
      projects: { "lin-website": "delivery" },
    },
    states: {},
    closeOnDone: false,
    ...extra,
  };
}

/** The team of every workflow state the fake knows. */
export const stateTeamId = "team-1";

/** The fake Linear's app user, the viewer of its app token. */
export const appUserId = "app-user-1";

/** An agent session as the fake's `agentSessions` query returns it. */
export interface FakeSession {
  id: string;
  createdAt: string;
  status: string;
  dismissedAt?: string | null;
  appUser: { id: string };
  creator?: { id: string } | null;
  issue?: { id: string; state?: { type: string } | null; delegate?: { id: string } | null } | null;
}

/** An issue delegated to the fake's app, in a backlog state. */
export function delegatedIssue(id = "lin-issue-1", stateType = "backlog") {
  return { id, state: { type: stateType }, delegate: { id: appUserId } };
}

/** A session of the fake's app on its issue, created `ageMs` before `now`. */
export function appSession(id: string, now: number, ageMs: number, extra: Partial<FakeSession> = {}): FakeSession {
  return {
    id,
    createdAt: new Date(now - ageMs).toISOString(),
    status: "pending",
    appUser: { id: appUserId },
    creator: { id: "user-ryan" },
    issue: delegatedIssue(),
    ...extra,
  };
}

/** A comment as the fake's comment query returns it. */
export interface FakeComment {
  id: string;
  body: string;
  url: string;
  issueId: string | null;
  user: { id: string; name: string; displayName: string; app: boolean; guest?: boolean } | null;
  botActor?: { name: string } | null;
  agentSession?: { appUser: { id: string } } | null;
  parent?: { agentSession?: { appUser: { id: string } } | null } | null;
}

/** A person's top-level comment on the delegated issue. */
export function humanComment(id = "lin-comment-1", extra: Partial<FakeComment> = {}): FakeComment {
  return {
    id,
    body: "Use the DevKitC-1 footprint.",
    url: `https://linear.app/x/issue/DIL-1#comment-${id}`,
    issueId: "lin-issue-1",
    user: { id: "user-ryan", name: "Ryan Dillon", displayName: "ryan", app: false },
    botActor: null,
    agentSession: null,
    parent: null,
    ...extra,
  };
}

/** An owner item the fake Linear created; a state move to `st-<type>` sets its state type. */
export interface FakeOwnerIssue {
  id: string;
  identifier: string;
  url: string;
  stateType: string;
}

/**
 * A Paperclip issue as the host returns it, open and assigned to the owner,
 * created by an agent. Seed it with `harness.seed({ issues: [...] })`.
 */
export function ownerIssue(id: string, extra: Partial<Issue> = {}): Issue {
  const now = new Date("2026-12-09T08:00:00Z");
  return {
    id,
    companyId,
    projectId: null,
    goalId: null,
    parentId: null,
    title: "Approve the Q1 budget",
    description: "Pick option A or B.",
    status: "todo",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: "user-owner",
    createdByAgentId: "agent-ceo",
    createdByUserId: null,
    identifier: "PCL-102",
    originKind: "manual",
    originId: null,
    hiddenAt: null,
    createdAt: now,
    updatedAt: now,
    ...extra,
  } as Issue;
}

/**
 * A fake Linear: mints tokens, answers the issue query, records every write.
 * The issue is in `stateTeamId` unless `teamId` says otherwise; null gives no team.
 * `sessions` answers the agent sessions query, in the given order.
 */
export function fakeLinear(
  issue: { labels: string[]; projectId: string | null; stateType?: string; teamId?: string | null },
  sessions: FakeSession[] = [],
  comments: FakeComment[] = [],
) {
  const activities: Array<{ type: string; body: string }> = [];
  const urls: Array<{ label: string; url: string }> = [];
  const stateMoves: Array<{ id: string; stateId: string }> = [];
  const teamQueries: Array<{ issue: string; state: string }> = [];
  const commentQueries: string[] = [];
  const ownerIssues = new Map<string, FakeOwnerIssue>();
  const createInputs: Array<Record<string, unknown>> = [];
  const createdComments: Array<{ issueId: string; body: string }> = [];
  /** Set to make the next issue create fail after Linear stored the issue, as a lost answer does. */
  const faults = { loseCreateAnswer: false };
  let tokens = 0;
  const fetch: Fetch = async (url, init) => {
    if (url === LINEAR_TOKEN_URL) {
      tokens++;
      expect(init.body).toContain("grant_type=client_credentials");
      return { status: 200, ok: true, json: async () => ({ access_token: `tok-${tokens}`, expires_in: 2592000 }) };
    }
    expect(url).toBe(LINEAR_GRAPHQL_URL);
    const { query, variables } = JSON.parse(init.body) as {
      query: string;
      variables: {
        id?: string;
        ids?: string[];
        issue?: string;
        state?: string;
        team?: string;
        type?: string;
        name?: string;
        input?: { content?: { type: string; body: string }; addedExternalUrls?: typeof urls; stateId?: string; id?: string; teamId?: string; issueId?: string; body?: string };
      };
    };
    const ok = (data: unknown) => ({ status: 200, ok: true, json: async () => ({ data }) });
    const failed = (message: string) => ({ status: 200, ok: true, json: async () => ({ errors: [{ message }] }) });
    const ref = (i: FakeOwnerIssue) => ({ id: i.id, identifier: i.identifier, url: i.url, state: { type: i.stateType } });
    if (query.includes("CreateOwnerIssue")) {
      const input = variables.input!;
      createInputs.push(input);
      if (ownerIssues.has(input.id!)) return failed("Entity already exists");
      const issue = { id: input.id!, identifier: `OWN-${ownerIssues.size + 1}`, url: `https://linear.app/x/issue/OWN-${ownerIssues.size + 1}`, stateType: "backlog" };
      ownerIssues.set(issue.id, issue);
      if (faults.loseCreateAnswer) {
        faults.loseCreateAnswer = false;
        return { status: 502, ok: false, json: async () => ({}) };
      }
      return ok({ issueCreate: { success: true, issue: ref(issue) } });
    }
    if (query.includes("OwnerIssues")) {
      return ok({ issues: { nodes: variables.ids!.filter((id) => ownerIssues.has(id)).map((id) => ref(ownerIssues.get(id)!)) } });
    }
    if (query.includes("TeamStates")) {
      return ok({ workflowStates: { nodes: [{ id: `st-${variables.type}-late`, position: 2 }, { id: `st-${variables.type}`, position: 1 }] } });
    }
    if (query.includes("LabelByName")) {
      const nodes = variables.name === "owner-question" ? [{ id: "label-workspace", team: null }, { id: "label-team", team: { id: stateTeamId } }] : [];
      return ok({ issueLabels: { nodes } });
    }
    if (query.includes("commentCreate")) {
      createdComments.push({ issueId: variables.input!.issueId!, body: variables.input!.body! });
      return ok({ commentCreate: { success: true } });
    }
    if (query.includes("AppAgentSessions")) {
      // The fields recovery reads, so a renamed field fails a test.
      for (const field of ["viewer { id }", "orderBy: createdAt", "createdAt", "status", "dismissedAt", "appUser { id }", "creator { id }", "state { type }", "delegate { id }"]) {
        expect(query).toContain(field);
      }
      return ok({ viewer: { id: appUserId }, agentSessions: { nodes: sessions } });
    }
    if (query.includes("agentActivityCreate")) {
      activities.push(variables.input!.content!);
      return ok({ agentActivityCreate: { success: true } });
    }
    if (query.includes("agentSessionUpdate")) {
      urls.push(...variables.input!.addedExternalUrls!);
      return ok({ agentSessionUpdate: { success: true } });
    }
    if (query.includes("issueUpdate")) {
      stateMoves.push({ id: variables.id!, stateId: variables.input!.stateId! });
      const moved = ownerIssues.get(variables.id!);
      if (moved) moved.stateType = variables.input!.stateId!.replace(/^st-/, "");
      return ok({ issueUpdate: { success: true } });
    }
    if (query.includes("StateTeams")) {
      teamQueries.push({ issue: variables.issue!, state: variables.state! });
      const team = issue.teamId === null ? null : { id: issue.teamId ?? stateTeamId };
      return ok({ issue: { team }, workflowState: { team: { id: stateTeamId } } });
    }
    if (query.includes("query Comment(")) {
      // The fields the comment import reads, so a renamed field fails a test.
      for (const field of ["viewer { id }", "user { id name displayName app guest }", "botActor", "agentSession { appUser { id } }", "parent {"]) {
        expect(query).toContain(field);
      }
      commentQueries.push(variables.id!);
      const comment = comments.find((c) => c.id === variables.id);
      if (!comment) return { status: 200, ok: true, json: async () => ({ errors: [{ message: "Entity not found: Comment" }] }) };
      return ok({ viewer: { id: appUserId }, comment });
    }
    if (query.includes("IssueState")) return ok({ issue: { state: { type: issue.stateType ?? "started" } } });
    return ok({
      issue: {
        id: "lin-issue-1",
        identifier: "DIL-1",
        title: "Fix the footer",
        description: "It overlaps on mobile.",
        url: "https://linear.app/x/issue/DIL-1",
        project: issue.projectId ? { id: issue.projectId } : null,
        labels: { nodes: issue.labels.map((name) => ({ name })) },
      },
    });
  };
  return {
    issue,
    sessions,
    fetch,
    activities,
    urls,
    stateMoves,
    teamQueries,
    commentQueries,
    ownerIssues,
    createInputs,
    createdComments,
    faults,
    tokenCount: () => tokens,
    api: new LinearApi(fetch, new AppTokenSource(fetch, "client-1", "secret")),
  };
}

export const created = { action: "created", agentSession: { id: "sess-1", issueId: "lin-issue-1", creatorId: "user-ryan" } };
