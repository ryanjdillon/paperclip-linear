import type { Issue } from "@paperclipai/plugin-sdk";
import type { LinearConfig, MirrorTeamConfig } from "./config.js";
import { ORIGIN_KIND } from "./intake.js";
import type { MirrorDeps, MirrorRule, MirrorTarget } from "./mirror.js";
import { labelIdFor, mirrorWarnedKey, ownerMirrorKey, type MirrorRecord } from "./mirror-state.js";
import { isOwner, isOwnerItem, mirrorUuid, ownerRole, withFooter } from "./owner-rule.js";

/**
 * The team rule (ADR 0010): an agent puts the label `linear:<TEAM>` on a
 * Paperclip issue that it created, and the issue gets a Linear issue in that
 * team. The team key must be in the `mirrorTeams` allowlist. Under a task
 * from Linear, the Linear issue is a sub-issue of that task's issue.
 */

/** The Paperclip label prefix that asks for a Linear issue in a team. */
export const TEAM_LABEL_PREFIX = "linear:";

/** The most parents read to find an ancestor from Linear. */
export const MAX_ANCESTOR_DEPTH = 10;

/** The team keys in the issue's `linear:<TEAM>` labels, upper case, without repeats. */
export function teamKeys(issue: Pick<Issue, "labels">): string[] {
  const keys = (issue.labels ?? [])
    .map((label) => label.name.trim())
    .filter((name) => name.toLowerCase().startsWith(TEAM_LABEL_PREFIX))
    .map((name) => name.slice(TEAM_LABEL_PREFIX.length).trim().toUpperCase())
    .filter((key) => key !== "");
  return [...new Set(keys)];
}

/** The issue fields the rule reads. */
export type TeamItemFields = Pick<
  Issue,
  "status" | "assigneeUserId" | "assigneeAgentId" | "originKind" | "createdByAgentId" | "labels"
> & { hiddenAt?: Date | string | null };

/**
 * True when an issue asks for a Linear issue in a team: open, created by an
 * agent, assigned to no one, not hidden, not from intake, and with a
 * `linear:<TEAM>` label. The rule also checks the key against the allowlist,
 * and logs a refused key once.
 */
export function isTeamItem(issue: TeamItemFields): boolean {
  if (issue.status === "done" || issue.status === "cancelled") return false;
  if (!issue.createdByAgentId) return false;
  if (issue.assigneeUserId || issue.assigneeAgentId) return false;
  if (issue.originKind === ORIGIN_KIND) return false;
  if (issue.hiddenAt) return false;
  return teamKeys(issue).length > 0;
}

/** The Linear issue id for a team item; another seed than the owner rule's. */
export function teamIssueUuid(companyId: string, paperclipIssueId: string): string {
  return mirrorUuid("paperclip-linear:team-item", companyId, paperclipIssueId);
}

/** The Linear description: the Paperclip description and a link back. */
export function teamItemDescription(issue: Pick<Issue, "id" | "identifier" | "description">, paperclipUrl?: string): string {
  return withFooter(issue, paperclipUrl, "A comment here goes to the Paperclip issue.");
}

/**
 * How long a child waits for an ancestor that will be mirrored but has no
 * Linear issue yet. It is the create backoff: an ancestor whose create keeps
 * failing is passed over after it, so the child is not held for ever.
 */
export const ANCESTOR_WAIT_MS = 24 * 60 * 60 * 1000;

/** The answer of the ancestor walk: a Linear parent, none, or wait for an ancestor. */
export type AncestorParent = { parentId: string | null } | "defer";

/**
 * The Linear issue of the nearest ancestor that came from Linear: a task
 * from intake (its origin is the Linear issue id), or an issue mirrored to
 * Linear already. An ancestor that will be mirrored but is not linked yet
 * (a pending record, or none yet) makes the child wait, so that it becomes a
 * sub-issue on a later run. After `ANCESTOR_WAIT_MS` from the ancestor's
 * record (or the ancestor's creation, when it has no record), the walk
 * passes over it to the next ancestor. Only `MAX_ANCESTOR_DEPTH` parents
 * are read.
 */
export async function linkedAncestor(
  deps: MirrorDeps,
  issue: Pick<Issue, "parentId">,
  willMirror: (issue: Issue) => boolean,
  now = Date.now(),
): Promise<AncestorParent> {
  const { ctx, companyId } = deps;
  const waiting = (since: Date | string | null | undefined) => since !== null && since !== undefined && now - new Date(since).getTime() < ANCESTOR_WAIT_MS;
  const seen = new Set<string>();
  let parentId = issue.parentId;
  for (let depth = 0; parentId && depth < MAX_ANCESTOR_DEPTH && !seen.has(parentId); depth++) {
    seen.add(parentId);
    const parent = await ctx.issues.get(parentId, companyId);
    if (!parent) break;
    if (parent.originKind === ORIGIN_KIND && parent.originId) return { parentId: parent.originId };
    const record = (await ctx.state.get(ownerMirrorKey(parent.id))) as MirrorRecord | null;
    if (record?.status === "linked") return { parentId: record.linearIssueId };
    if (record?.status === "pending" ? waiting(record.createdAt) : !record && willMirror(parent) && waiting(parent.createdAt)) return "defer";
    parentId = parent.parentId;
  }
  return { parentId: null };
}

/**
 * Log a warning about one issue once: the reconcile job sees the issue every
 * run, and the warning does not change between runs.
 */
async function warnOnce(deps: MirrorDeps, issueId: string, message: string, meta: Record<string, unknown>): Promise<void> {
  const key = mirrorWarnedKey(issueId);
  const warned = ((await deps.ctx.state.get(key)) as string[] | null) ?? [];
  if (warned.includes(message)) return;
  await deps.ctx.state.set(key, [...warned, message]);
  deps.ctx.logger.warn(message, { issueId, ...meta });
}

/** The team rule for a configured `mirrorTeams` allowlist. */
export function teamRule(config: LinearConfig, teams: Record<string, MirrorTeamConfig>): MirrorRule {
  const queue = config.ownerQueue;
  /** The allowed team of an eligible issue with one team label; null otherwise. */
  const teamOf = (issue: Issue): MirrorTeamConfig | null => {
    if (!isTeamItem(issue)) return null;
    const keys = teamKeys(issue);
    return keys.length === 1 ? (teams[keys[0]] ?? null) : null;
  };
  const matches = (issue: Issue) => teamOf(issue) !== null;
  const willMirror = (issue: Issue) => matches(issue) || (queue !== undefined && isOwnerItem(issue, queue));
  const teamIds = new Set(Object.values(teams).map((team) => team.teamId));
  return {
    name: "team",
    matches,
    noteSkipped: async (deps, issue) => {
      // An eligible issue whose team label the allowlist refuses, or that has two.
      if (!isTeamItem(issue) || matches(issue)) return;
      const keys = teamKeys(issue);
      await warnOnce(deps, issue.id, keys.length > 1 ? "A Paperclip issue has more than one linear:<TEAM> label; it is not mirrored" : "A Paperclip issue names a team that is not in mirrorTeams; it is not mirrored", { keys });
    },
    parked: async (deps, record) => {
      if (!record.teamId || teamIds.has(record.teamId)) return false;
      await warnOnce(deps, record.paperclipIssueId, "A pending mirrored issue's team left mirrorTeams; it waits until the team is back", {
        teamId: record.teamId,
      });
      return true;
    },
    target: async (deps, issue): Promise<MirrorTarget | null> => {
      const team = teamOf(issue);
      if (!team) return null;
      // Wait for an ancestor that is about to get its Linear issue; a later
      // run creates this one as its sub-issue.
      const ancestor = await linkedAncestor(deps, issue, willMirror);
      if (ancestor === "defer") return null;
      const labelId = await labelIdFor(deps.ctx, deps.linear, team.teamId, team.labelId, team.labelName);
      const { parentId } = ancestor;
      return { teamId: team.teamId, ...(labelId ? { labelId } : {}), ...(parentId ? { parentId } : {}) };
    },
    linearId: teamIssueUuid,
    description: teamItemDescription,
    wakes: (author) => isOwner(author, config),
    role: (author) => ownerRole(author, config),
  };
}
