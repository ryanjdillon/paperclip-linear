import { createHash } from "node:crypto";
import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { LinearConfig, OwnerQueueConfig } from "./config.js";
import { ORIGIN_KIND } from "./intake.js";
import { LinearError, type LinearApi, type LinearIssueRef } from "./linear/api.js";
import { moveIssue } from "./status.js";

/**
 * Owner queue (ADR 0009): Paperclip issues that agents assign to the owner
 * get a Linear issue, because the owner works in Linear and agents cannot
 * write there. Comments come back through the comment import (ADR 0008), and
 * a close on one side closes the other.
 */

/** Paperclip events that can make an issue an owner item, or change one. */
export const OWNER_EVENTS = ["issue.created", "issue.updated"] as const;

/** Paperclip statuses of an open issue; the reconcile job lists each one. */
export const OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
/** Issues read from Paperclip in one list call. */
export const OWNER_PAGE = 100;
/** The most pages one run reads for one status, so a runaway list stops. */
export const OWNER_MAX_PAGES = 20;
/** The most Linear issues one run creates for one company, to stay under Linear's rate limit. */
export const OWNER_CREATE_LIMIT = 50;

/**
 * Failed creates for one owner item before the plugin slows down. Linear's
 * error for an id that is taken is not documented, so the plugin cannot tell
 * it from a wrong team or label in the config. It never gives up for good:
 * after this many failures it tries once in `CREATE_BACKOFF_MS`, and a config
 * change starts the count again. A rate-limit refusal does not count.
 */
export const MAX_CREATE_ATTEMPTS = 3;
/** The wait between creates after `MAX_CREATE_ATTEMPTS` failures. */
export const CREATE_BACKOFF_MS = 24 * 60 * 60 * 1000;

const CLOSED_LINEAR = new Set(["completed", "canceled"]);

/** What the plugin remembers about one owner item. */
export interface OwnerMirror {
  companyId: string;
  paperclipIssueId: string;
  /** Chosen before the create call (`ownerIssueUuid`), so a retry finds or reuses it. */
  linearIssueId: string;
  /** `pending` until Linear confirms the issue. */
  status: "pending" | "linked";
  /** Failed creates so far, rate-limit refusals not counted. */
  attempts?: number;
  /** After `MAX_CREATE_ATTEMPTS` failures: no create before this time (ms). */
  retryAfter?: number;
  identifier?: string;
  url?: string;
  createdAt: string;
  /**
   * Recorded before the close is written, so the echo from the other side
   * does nothing. `applied` is set after the write; until then the reconcile
   * job tries the close again.
   */
  closed?: { by: "paperclip" | "linear"; status: string; at: string; applied?: boolean };
  /** When the plugin said in Linear that the issue left the owner; cleared when it comes back. */
  movedAwayAt?: string;
}

/** Paperclip issue id to its owner item record. */
export function ownerMirrorKey(paperclipIssueId: string) {
  return { scopeKind: "instance", stateKey: `owner-mirror:${paperclipIssueId}` } as const;
}

/** Linear issue id to the Paperclip issue it mirrors, for webhooks and comments. */
export function ownerLinearKey(linearIssueId: string) {
  return { scopeKind: "instance", stateKey: `owner-mirror-linear:${linearIssueId}` } as const;
}

/** The value at `ownerLinearKey`. */
export interface OwnerLinearLink {
  companyId: string;
  paperclipIssueId: string;
}

/**
 * Paperclip issue ids of a company's owner items that are not closed. Plugin
 * state cannot be listed, so the reconcile job reads this list.
 */
export function ownerIndexKey(companyId: string) {
  return { scopeKind: "instance", stateKey: `owner-mirror-open:${companyId}` } as const;
}

/**
 * The Linear issue id for a Paperclip issue. It is the same on every call, so
 * two workers that both create the issue send the same id, and Linear makes
 * one issue. Linear accepts a caller's id in UUID v4 format, so the version
 * and variant bits are set.
 */
export function ownerIssueUuid(companyId: string, paperclipIssueId: string): string {
  const bytes = createHash("sha256").update(`paperclip-linear:owner-item:${companyId}:${paperclipIssueId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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

export interface OwnerDeps {
  ctx: PluginContext;
  linear: LinearApi;
  companyId: string;
  config: LinearConfig;
}

export type OwnerOutcome =
  | "off"
  | "not_owner_item"
  | "busy"
  | "observed"
  | "created"
  | "linked"
  | "failed"
  | "waiting"
  | "closed_in_linear"
  | "moved_away_noted"
  | "back_with_owner"
  | "unchanged";

/** Paperclip issues that a sync handles now, in this worker. */
const inSync = new Set<string>();

/**
 * Bring one Paperclip issue's owner item in line: create the Linear issue for
 * a new owner item, close it when the Paperclip issue closes, and say once in
 * Linear when the issue goes back to an agent. Safe to call again with the
 * same issue: every write is recorded before it is made.
 *
 * Two calls for one issue in this worker do not run at the same time; the
 * second returns `busy`, and the next reconcile run picks up what it missed.
 */
export async function syncOwnerItem(deps: OwnerDeps, issue: Issue, now = Date.now()): Promise<OwnerOutcome> {
  const queue = deps.config.ownerQueue;
  if (!queue) return "off";
  if (inSync.has(issue.id)) return "busy";
  inSync.add(issue.id);
  try {
    return await sync(deps, queue, issue, now);
  } finally {
    inSync.delete(issue.id);
  }
}

async function sync(deps: OwnerDeps, queue: OwnerQueueConfig, issue: Issue, now: number): Promise<OwnerOutcome> {
  const { ctx, linear } = deps;
  let mirror = (await ctx.state.get(ownerMirrorKey(issue.id))) as OwnerMirror | null;
  if (mirror?.status === "pending") {
    // Creates failed often; wait, without a Linear call, until the backoff ends.
    if (mirror.retryAfter !== undefined && now < mirror.retryAfter && isOwnerItem(issue, queue)) return "waiting";
    // An earlier create may have reached Linear and then failed to record.
    const ref = (await linear.issueRefs([mirror.linearIssueId])).get(mirror.linearIssueId);
    if (ref) {
      mirror = await markLinked(ctx, mirror, ref);
    } else if (!isOwnerItem(issue, queue)) {
      await dropMirror(ctx, mirror);
      return "not_owner_item";
    } else {
      return createMirror(deps, queue, issue, mirror, now);
    }
  }
  if (!mirror) return isOwnerItem(issue, queue) ? createMirror(deps, queue, issue, null, now) : "not_owner_item";

  // A linked owner item.
  if (issue.status === "done" || issue.status === "cancelled") {
    if (mirror.closed?.applied) return "unchanged";
    if (deps.config.mode === "observe") return observe(ctx, "close the owner item in Linear", issue);
    const closed = mirror.closed ?? { by: "paperclip", status: issue.status, at: new Date(now).toISOString() };
    await ctx.state.set(ownerMirrorKey(issue.id), { ...mirror, closed } satisfies OwnerMirror);
    // Read the Linear state first: when the owner closed it in Linear, this is
    // the echo, and a retry after a failed move does not move it twice.
    const ref = (await linear.issueRefs([mirror.linearIssueId])).get(mirror.linearIssueId);
    if (ref && !CLOSED_LINEAR.has(ref.stateType ?? "")) {
      const stateId = await teamState(linear, queue.teamId, issue.status === "done" ? "completed" : "canceled");
      if (stateId) await moveIssue(ctx, linear, mirror.linearIssueId, stateId);
      else ctx.logger.warn("The owner queue team has no state for a closed issue", { teamId: queue.teamId, status: issue.status });
    }
    await closeApplied(ctx, { ...mirror, closed });
    return "closed_in_linear";
  }
  if (mirror.closed) {
    // A reopened issue keeps its closed Linear issue (ADR 0009), and leaves the open list.
    if (mirror.closed.applied) {
      await editIndex(ctx, mirror.companyId, (ids) => ids.filter((id) => id !== issue.id));
      return "unchanged";
    }
    // A close that was recorded but not marked applied.
    const ref = (await linear.issueRefs([mirror.linearIssueId])).get(mirror.linearIssueId);
    if (CLOSED_LINEAR.has(ref?.stateType ?? "")) {
      // From Linear: the Paperclip write failed, and the reconcile job tries it
      // again. From Paperclip: the Linear move was made, and the issue was
      // opened again in Paperclip, so it is a reopen after a close.
      if (mirror.closed.by === "linear") return "unchanged";
      await closeApplied(ctx, { ...mirror, closed: mirror.closed });
      return "unchanged";
    }
    // The close did not happen on either side, and the issue is open: forget it.
    const { closed: _, ...open } = mirror;
    mirror = open;
    await ctx.state.set(ownerMirrorKey(issue.id), mirror satisfies OwnerMirror);
  }
  const withOwner = isOwnerItem(issue, queue);
  // Only a move to an agent gets a note; other changes (another person, an
  // agent's own issue edits) leave the Linear issue as it is.
  if (!withOwner && issue.assigneeAgentId && !mirror.movedAwayAt) {
    if (deps.config.mode === "observe") return observe(ctx, "say in Linear that the owner item went back to an agent", issue);
    await ctx.state.set(ownerMirrorKey(issue.id), { ...mirror, movedAwayAt: new Date(now).toISOString() } satisfies OwnerMirror);
    await linear.createComment(
      mirror.linearIssueId,
      "This issue moved back to an agent in Paperclip, so it no longer waits for you. It stays open here; close it if it is done.",
    );
    return "moved_away_noted";
  }
  if (withOwner && mirror.movedAwayAt) {
    const { movedAwayAt: _, ...rest } = mirror;
    await ctx.state.set(ownerMirrorKey(issue.id), rest satisfies OwnerMirror);
    return "back_with_owner";
  }
  return "unchanged";
}

/**
 * Create the Linear issue for an owner item. The record, with the Linear id,
 * is written before the call. If the call fails after Linear made the issue,
 * the next sync finds the issue by that id and links it.
 */
async function createMirror(
  deps: OwnerDeps,
  queue: OwnerQueueConfig,
  issue: Issue,
  pending: OwnerMirror | null,
  now: number,
): Promise<OwnerOutcome> {
  const { ctx, linear, companyId, config } = deps;
  if (config.mode === "observe") return observe(ctx, "create an owner item in Linear", issue);
  let mirror = pending;
  if (!mirror) {
    mirror = {
      companyId,
      paperclipIssueId: issue.id,
      linearIssueId: ownerIssueUuid(companyId, issue.id),
      status: "pending",
      createdAt: new Date(now).toISOString(),
    };
    await ctx.state.set(ownerMirrorKey(issue.id), mirror);
  }
  // Write the reverse link and the open-list entry also for a reused record:
  // a record that a race brought back can lack them, and then the owner's
  // comments and closes would find no Paperclip issue. Both writes are
  // idempotent.
  await ctx.state.set(ownerLinearKey(mirror.linearIssueId), { companyId, paperclipIssueId: issue.id } satisfies OwnerLinearLink);
  await editIndex(ctx, companyId, (ids) => (ids.includes(issue.id) ? ids : [...ids, issue.id]));
  const labelId = await ownerLabelId(ctx, linear, queue);
  let ref: LinearIssueRef;
  try {
    ref = await linear.createIssue({
      id: mirror.linearIssueId,
      teamId: queue.teamId,
      title: issue.identifier ? `${issue.identifier}: ${issue.title}` : issue.title,
      description: ownerItemDescription(issue, config.paperclipUrl),
      assigneeId: queue.assigneeLinearUserId,
      ...(labelId ? { labelIds: [labelId] } : {}),
    });
  } catch (error) {
    // A rate-limit refusal says nothing about the request; the next run tries again.
    if (error instanceof LinearError && error.rateLimited) throw error;
    // Another worker can have created it with the same id. A failed read
    // throws here too and does not count as a failed create.
    const existing = (await linear.issueRefs([mirror.linearIssueId])).get(mirror.linearIssueId);
    if (existing) {
      await markLinked(ctx, mirror, existing);
      return "linked";
    }
    // A wrong team, assignee, or label in the config, or an id that a deleted
    // or archived issue holds. The plugin cannot tell them apart, so it slows
    // down and never gives up for good.
    const attempts = (mirror.attempts ?? 0) + 1;
    const retryAfter = attempts >= MAX_CREATE_ATTEMPTS ? now + CREATE_BACKOFF_MS : undefined;
    await ctx.state.set(ownerMirrorKey(issue.id), { ...mirror, attempts, ...(retryAfter ? { retryAfter } : {}) } satisfies OwnerMirror);
    ctx.logger.error("Could not create an owner item in Linear", {
      companyId,
      paperclipIssueId: issue.id,
      linearIssueId: mirror.linearIssueId,
      attempts,
      ...(retryAfter ? { retryAfter: new Date(retryAfter).toISOString() } : {}),
      error: String(error),
    });
    return "failed";
  }
  await markLinked(ctx, mirror, ref);
  ctx.logger.info("Created an owner item in Linear", { companyId, paperclipIssueId: issue.id, linearIssue: ref.identifier });
  return pending ? "linked" : "created";
}

export type OwnerCloseOutcome = "unlinked" | "open" | "busy" | "unchanged" | "observed" | "closed_in_paperclip";

/**
 * A Linear `Issue` update delivery whose state changed. When the issue is an
 * owner item that the owner completed or canceled, close the Paperclip issue.
 */
export async function handleOwnerIssueEvent(deps: OwnerDeps, payload: OwnerIssuePayload): Promise<OwnerCloseOutcome> {
  const linearIssueId = payload.data?.id;
  if (typeof linearIssueId !== "string" || !deps.config.ownerQueue) return "unlinked";
  const link = (await deps.ctx.state.get(ownerLinearKey(linearIssueId))) as OwnerLinearLink | null;
  if (!link || link.companyId !== deps.companyId) return "unlinked";
  // Read the state from Linear, as the comment import reads the comment.
  const ref = (await deps.linear.issueRefs([linearIssueId])).get(linearIssueId);
  return closeFromLinear(deps, link.paperclipIssueId, ref?.stateType ?? null);
}

/** A Linear `Issue` data change delivery; `data` is the issue. */
export interface OwnerIssuePayload {
  type?: unknown;
  action?: string;
  data?: { id?: unknown };
  updatedFrom?: Record<string, unknown>;
}

/**
 * Close the Paperclip issue of an owner item that is completed (done) or
 * canceled (cancelled) in Linear. The close is recorded first, so the
 * Paperclip event it causes does not move the Linear issue again.
 */
async function closeFromLinear(
  deps: OwnerDeps,
  paperclipIssueId: string,
  stateType: string | null,
  now = Date.now(),
): Promise<OwnerCloseOutcome> {
  const { ctx, companyId } = deps;
  const status = stateType === "completed" ? "done" : stateType === "canceled" ? "cancelled" : null;
  if (!status) return "open";
  if (inSync.has(paperclipIssueId)) return "busy";
  inSync.add(paperclipIssueId);
  try {
    const mirror = (await ctx.state.get(ownerMirrorKey(paperclipIssueId))) as OwnerMirror | null;
    if (!mirror || mirror.status !== "linked" || mirror.closed?.applied) return "unchanged";
    const issue = await ctx.issues.get(paperclipIssueId, companyId);
    if (!issue) return "unchanged";
    if (issue.status === "done" || issue.status === "cancelled") {
      // Closed on both sides already; the sync of the Paperclip close records it.
      return "unchanged";
    }
    if (deps.config.mode === "observe") return observe(ctx, "close a Paperclip issue closed in Linear", issue);
    const closed = { by: "linear" as const, status, at: new Date(now).toISOString() };
    await ctx.state.set(ownerMirrorKey(paperclipIssueId), { ...mirror, closed } satisfies OwnerMirror);
    await ctx.issues.update(paperclipIssueId, { status }, companyId);
    await closeApplied(ctx, { ...mirror, closed });
    return "closed_in_paperclip";
  } finally {
    inSync.delete(paperclipIssueId);
  }
}

export interface OwnerReport {
  listed: number;
  created: number;
  linked: number;
  /** Creates that failed in this run (see `MAX_CREATE_ATTEMPTS`). */
  failed: number;
  closedInLinear: number;
  closedInPaperclip: number;
  movedAway: number;
  observed: number;
  errors: number;
}

/**
 * The owner queue part of the reconcile job, for one company. Events arrive
 * at most once, so it lists the open Paperclip issues and creates the owner
 * items that have no Linear issue (also the backfill when the queue is first
 * turned on). Then it checks each open owner item on both sides and closes
 * or notes what changed.
 */
export async function reconcileOwnerQueue(deps: OwnerDeps, now: number): Promise<OwnerReport> {
  const { ctx, linear, companyId, config } = deps;
  const report: OwnerReport = {
    listed: 0,
    created: 0,
    linked: 0,
    failed: 0,
    closedInLinear: 0,
    closedInPaperclip: 0,
    movedAway: 0,
    observed: 0,
    errors: 0,
  };
  const queue = config.ownerQueue;
  if (!queue) return report;
  // Every create call counts against the limit: new ones, retries of pending
  // records, and failures, so a run of failing retries cannot go past it.
  const spent = () => report.created + report.linked + report.failed + report.observed + report.errors;
  const count = (outcome: OwnerOutcome | OwnerCloseOutcome) => {
    if (outcome === "created") report.created++;
    else if (outcome === "linked") report.linked++;
    else if (outcome === "failed") report.failed++;
    else if (outcome === "closed_in_linear") report.closedInLinear++;
    else if (outcome === "closed_in_paperclip") report.closedInPaperclip++;
    else if (outcome === "moved_away_noted") report.movedAway++;
    else if (outcome === "observed") report.observed++;
  };

  for (const status of OPEN_STATUSES) {
    for (let page = 0; page < OWNER_MAX_PAGES; page++) {
      const issues = await ctx.issues.list({ companyId, status, limit: OWNER_PAGE, offset: page * OWNER_PAGE });
      for (const issue of issues) {
        if (!isOwnerItem(issue, queue)) continue;
        report.listed++;
        if (spent() >= OWNER_CREATE_LIMIT) continue;
        try {
          count(await syncOwnerItem(deps, issue, now));
        } catch (error) {
          report.errors++;
          ctx.logger.error("Owner queue sync failed for an issue", { companyId, issueId: issue.id, error: String(error) });
          if (rateLimited(error)) return stopForRateLimit(ctx, companyId, report);
        }
      }
      if (issues.length < OWNER_PAGE) break;
    }
  }

  const open = ((await ctx.state.get(ownerIndexKey(companyId))) as string[] | null) ?? [];
  const mirrors: OwnerMirror[] = [];
  for (const id of open) {
    const mirror = (await ctx.state.get(ownerMirrorKey(id))) as OwnerMirror | null;
    if (mirror) mirrors.push(mirror);
    else await editIndex(ctx, companyId, (ids) => ids.filter((x) => x !== id));
  }
  let refs: Map<string, LinearIssueRef>;
  try {
    refs = await linear.issueRefs(mirrors.filter((m) => m.status === "linked").map((m) => m.linearIssueId));
  } catch (error) {
    report.errors++;
    ctx.logger.error("Owner queue could not read the Linear issues", { companyId, error: String(error) });
    return report;
  }
  for (const mirror of mirrors) {
    if (mirror.status === "pending" && spent() >= OWNER_CREATE_LIMIT) continue;
    try {
      const issue = await ctx.issues.get(mirror.paperclipIssueId, companyId);
      if (!issue) {
        // Deleted in Paperclip: nothing is left to sync.
        await editIndex(ctx, companyId, (ids) => ids.filter((x) => x !== mirror.paperclipIssueId));
        continue;
      }
      const stateType = refs.get(mirror.linearIssueId)?.stateType ?? null;
      const closedHere = issue.status === "done" || issue.status === "cancelled";
      if (mirror.status === "linked" && !closedHere && CLOSED_LINEAR.has(stateType ?? "")) {
        count(await closeFromLinear(deps, mirror.paperclipIssueId, stateType, now));
      } else {
        count(await syncOwnerItem(deps, issue, now));
      }
    } catch (error) {
      report.errors++;
      ctx.logger.error("Owner queue check failed for an owner item", { companyId, issueId: mirror.paperclipIssueId, error: String(error) });
      if (rateLimited(error)) return stopForRateLimit(ctx, companyId, report);
    }
  }
  return report;
}

function rateLimited(error: unknown): boolean {
  return error instanceof LinearError && error.rateLimited;
}

/** Linear refused a call for its rate limit: more calls in this run would be refused too. */
function stopForRateLimit(ctx: PluginContext, companyId: string, report: OwnerReport): OwnerReport {
  ctx.logger.warn("Linear rate limit; the owner queue stops this run for the company", { companyId });
  return report;
}

/**
 * Start the failed-create count again for a company's pending owner items.
 * Called when the config changes: a fixed team, assignee, or label should
 * work at the next run, not after a day of backoff. Pending items are on the
 * open list, so the list finds them all.
 */
export async function resetOwnerBackoff(ctx: PluginContext, companyId: string): Promise<number> {
  const ids = ((await ctx.state.get(ownerIndexKey(companyId))) as string[] | null) ?? [];
  let reset = 0;
  for (const id of ids) {
    // Claim the issue as a sync does, so a sync cannot drop the record
    // between this read and this write. An issue in a sync now is skipped;
    // that sync writes the record itself.
    if (inSync.has(id)) continue;
    inSync.add(id);
    try {
      const mirror = (await ctx.state.get(ownerMirrorKey(id))) as OwnerMirror | null;
      if (mirror?.status !== "pending" || (mirror.attempts === undefined && mirror.retryAfter === undefined)) continue;
      const { attempts: _a, retryAfter: _r, ...rest } = mirror;
      await ctx.state.set(ownerMirrorKey(id), rest satisfies OwnerMirror);
      reset++;
    } finally {
      inSync.delete(id);
    }
  }
  return reset;
}

/**
 * The Paperclip issue for a mirrored Linear issue, for the comment import. A
 * `pending` record counts too: a comment on the Linear issue shows that the
 * create reached Linear, and the next sync links the record.
 */
export async function ownerItemFor(
  ctx: PluginContext,
  companyId: string,
  linearIssueId: string,
): Promise<{ task: Issue; mirror: OwnerMirror } | null> {
  const link = (await ctx.state.get(ownerLinearKey(linearIssueId))) as OwnerLinearLink | null;
  if (!link || link.companyId !== companyId) return null;
  const mirror = (await ctx.state.get(ownerMirrorKey(link.paperclipIssueId))) as OwnerMirror | null;
  if (!mirror || mirror.linearIssueId !== linearIssueId) return null;
  const task = await ctx.issues.get(link.paperclipIssueId, companyId);
  return task ? { task, mirror } : null;
}

/** The Linear description: the Paperclip description and a link back. */
export function ownerItemDescription(issue: Pick<Issue, "id" | "identifier" | "description">, paperclipUrl?: string): string {
  const name = issue.identifier ?? issue.id;
  const link = paperclipUrl ? `[${name}](${paperclipUrl.replace(/\/$/, "")}/issues/${issue.id})` : name;
  const footer = `From Paperclip: ${link}. Your comment here goes to the Paperclip issue and wakes the agent that asked.`;
  const body = (issue.description ?? "").trim();
  return body ? `${body}\n\n---\n\n${footer}` : footer;
}

async function markLinked(ctx: PluginContext, mirror: OwnerMirror, ref: LinearIssueRef): Promise<OwnerMirror> {
  const linked: OwnerMirror = { ...mirror, status: "linked", identifier: ref.identifier, url: ref.url };
  await ctx.state.set(ownerMirrorKey(mirror.paperclipIssueId), linked);
  return linked;
}

/** Mark a close as written and take the owner item off the open list. */
async function closeApplied(ctx: PluginContext, mirror: OwnerMirror & { closed: NonNullable<OwnerMirror["closed"]> }): Promise<void> {
  await ctx.state.set(ownerMirrorKey(mirror.paperclipIssueId), { ...mirror, closed: { ...mirror.closed, applied: true } } satisfies OwnerMirror);
  await editIndex(ctx, mirror.companyId, (ids) => ids.filter((id) => id !== mirror.paperclipIssueId));
}

async function dropMirror(ctx: PluginContext, mirror: OwnerMirror): Promise<void> {
  await editIndex(ctx, mirror.companyId, (ids) => ids.filter((id) => id !== mirror.paperclipIssueId));
  await ctx.state.delete(ownerLinearKey(mirror.linearIssueId));
  await ctx.state.delete(ownerMirrorKey(mirror.paperclipIssueId));
}

function observe(ctx: PluginContext, action: string, issue: Issue): "observed" {
  ctx.logger.info(`Observe mode: would ${action}`, { paperclipIssueId: issue.id, identifier: issue.identifier });
  return "observed";
}

/**
 * Edits of one company's index run one after another. An event and the
 * reconcile job can both change the list; without the queue, the later
 * write drops the earlier one's change.
 */
const indexQueues = new Map<string, Promise<void>>();

async function editIndex(ctx: PluginContext, companyId: string, edit: (ids: string[]) => string[]): Promise<void> {
  const previous = indexQueues.get(companyId) ?? Promise.resolve();
  const next = previous.then(async () => {
    const ids = ((await ctx.state.get(ownerIndexKey(companyId))) as string[] | null) ?? [];
    const edited = edit(ids);
    if (edited.length !== ids.length || edited.some((id, i) => id !== ids[i])) await ctx.state.set(ownerIndexKey(companyId), edited);
  });
  indexQueues.set(companyId, next.catch(() => undefined));
  return next;
}

/** Team state ids and label ids change rarely; one worker keeps them. */
const stateIds = new Map<string, string | null>();
const labelIds = new Map<string, string | null>();

async function teamState(linear: LinearApi, teamId: string, type: "completed" | "canceled"): Promise<string | null> {
  const key = `${teamId}:${type}`;
  if (!stateIds.has(key) || stateIds.get(key) === null) stateIds.set(key, await linear.teamStateId(teamId, type));
  return stateIds.get(key) ?? null;
}

async function ownerLabelId(ctx: PluginContext, linear: LinearApi, queue: OwnerQueueConfig): Promise<string | null> {
  if (queue.labelId) return queue.labelId;
  if (!queue.labelName) return null;
  const key = `${queue.teamId}:${queue.labelName.toLowerCase()}`;
  if (!labelIds.has(key) || labelIds.get(key) === null) labelIds.set(key, await linear.labelIdByName(queue.teamId, queue.labelName));
  const id = labelIds.get(key) ?? null;
  if (!id) ctx.logger.warn("No Linear label has the owner queue label name; creating the owner item without it", { labelName: queue.labelName });
  return id;
}

/** Clear the worker caches; for tests. */
export function clearOwnerCaches(): void {
  stateIds.clear();
  labelIds.clear();
}
