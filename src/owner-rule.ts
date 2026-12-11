import { createHash } from "node:crypto";
import type { Issue } from "@paperclipai/plugin-sdk";
import type { LinearConfig, OwnerQueueConfig } from "./config.js";
import { ORIGIN_KIND } from "./intake.js";
import type { MirrorDeps, MirrorOutcome, MirrorRule } from "./mirror.js";
import { labelIdFor, observe, ownerMirrorKey, type MirrorRecord } from "./mirror-state.js";

/**
 * The owner rule (ADR 0009): Paperclip issues that agents assign to the
 * owner get a Linear issue, assigned to the owner, because the owner works in
 * Linear. The owner's answer in Linear wakes the agent that asked.
 */

/** A Linear issue id for a mirrored issue, the same on every call (see `ownerIssueUuid`). */
export function mirrorUuid(seed: string, companyId: string, paperclipIssueId: string): string {
  const bytes = createHash("sha256").update(`${seed}:${companyId}:${paperclipIssueId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The Linear issue id for an owner item. It is the same on every call, so
 * two workers that both create the issue send the same id, and Linear makes
 * one issue. Linear accepts a caller's id in UUID v4 format, so the version
 * and variant bits are set. The seed must not change: live records hold ids
 * made with it.
 */
export function ownerIssueUuid(companyId: string, paperclipIssueId: string): string {
  return mirrorUuid("paperclip-linear:owner-item", companyId, paperclipIssueId);
}

/** The issue fields the eligibility rule reads. */
export type OwnerItemFields = Pick<Issue, "status" | "assigneeUserId" | "assigneeAgentId" | "originKind" | "createdByAgentId"> & {
  hiddenAt?: Date | string | null;
};

/**
 * True when a Paperclip issue is an owner item: open, created by an agent,
 * assigned to the configured owner and to no agent, not hidden, and not
 * routed from Linear by intake, because that issue is in Linear already. The
 * owner's own issues (created by a person) stay in Paperclip.
 */
export function isOwnerItem(issue: OwnerItemFields, queue: OwnerQueueConfig): boolean {
  if (issue.status === "done" || issue.status === "cancelled") return false;
  if (!issue.createdByAgentId) return false;
  if (issue.assigneeUserId !== queue.paperclipUserId || issue.assigneeAgentId) return false;
  if (issue.originKind === ORIGIN_KIND) return false;
  return !issue.hiddenAt;
}

/** The Linear description: the Paperclip description and a link back. */
export function ownerItemDescription(issue: Pick<Issue, "id" | "identifier" | "description">, paperclipUrl?: string): string {
  return withFooter(issue, paperclipUrl, "Your comment here goes to the Paperclip issue and wakes the agent that asked.");
}

/** The Paperclip description, then a link back to the issue and a note on comments. */
export function withFooter(issue: Pick<Issue, "id" | "identifier" | "description">, paperclipUrl: string | undefined, note: string): string {
  const name = issue.identifier ?? issue.id;
  const link = paperclipUrl ? `[${name}](${paperclipUrl.replace(/\/$/, "")}/issues/${issue.id})` : name;
  const footer = `From Paperclip: ${link}. ${note}`;
  const body = (issue.description ?? "").trim();
  return body ? `${body}\n\n---\n\n${footer}` : footer;
}

/** The author is the configured owner, by Linear user id. */
export function isOwner(author: { id: string } | null, config: LinearConfig): boolean {
  const owner = config.ownerQueue?.assigneeLinearUserId;
  return Boolean(owner && author?.id === owner);
}

/** The author's role: the owner, or someone else. */
export function ownerRole(author: { id: string; guest: boolean }, config: LinearConfig): string {
  if (isOwner(author, config)) return "the owner";
  return author.guest ? "workspace guest, not the owner" : "workspace member, not the owner";
}

/** The owner rule for a configured owner queue. */
export function ownerRule(config: LinearConfig, queue: OwnerQueueConfig): MirrorRule {
  return {
    name: "owner",
    defaultTeamId: queue.teamId,
    matches: (issue) => isOwnerItem(issue, queue),
    target: async (deps) => {
      const labelId = await labelIdFor(deps.ctx, deps.linear, queue.teamId, queue.labelId, queue.labelName);
      return { teamId: queue.teamId, assigneeId: queue.assigneeLinearUserId, ...(labelId ? { labelId } : {}) };
    },
    linearId: ownerIssueUuid,
    description: ownerItemDescription,
    onOpenLinked: (deps, issue, record, now) => noteMovedAway(deps, issue, record, queue, now),
    wakes: (author) => isOwner(author, config),
    role: (author) => ownerRole(author, config),
  };
}

/**
 * Say once in Linear when an owner item goes back to an agent. Only a move to
 * an agent gets a note; other changes (another person, an agent's own issue
 * edits) leave the Linear issue as it is.
 */
async function noteMovedAway(
  deps: MirrorDeps,
  issue: Issue,
  record: MirrorRecord,
  queue: OwnerQueueConfig,
  now: number,
): Promise<MirrorOutcome | null> {
  const { ctx, linear } = deps;
  const withOwner = isOwnerItem(issue, queue);
  if (!withOwner && issue.assigneeAgentId && !record.movedAwayAt) {
    if (deps.config.mode === "observe") return observe(ctx, "say in Linear that the owner item went back to an agent", issue);
    await ctx.state.set(ownerMirrorKey(issue.id), { ...record, movedAwayAt: new Date(now).toISOString() } satisfies MirrorRecord);
    await linear.createComment(
      record.linearIssueId,
      "This issue moved back to an agent in Paperclip, so it no longer waits for you. It stays open here; close it if it is done.",
    );
    return "moved_away_noted";
  }
  if (withOwner && record.movedAwayAt) {
    const { movedAwayAt: _, ...rest } = record;
    await ctx.state.set(ownerMirrorKey(issue.id), rest satisfies MirrorRecord);
    return "back_with_owner";
  }
  return null;
}
