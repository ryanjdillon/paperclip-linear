import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { LinearConfig } from "./config.js";
import { LinearError, type LinearApi, type LinearIssueRef } from "./linear/api.js";
import {
  observe,
  ownerIndexKey,
  ownerLinearKey,
  ownerMirrorKey,
  recordRule,
  teamState,
  type MirrorRecord,
  type OwnerLinearLink,
} from "./mirror-state.js";
import { ownerRule } from "./owner-rule.js";
import { teamRule } from "./team-rule.js";
import { moveIssue } from "./status.js";

/**
 * Mirror Paperclip issues into Linear (ADR 0009, ADR 0010). A rule picks the
 * issues and says where their Linear issue goes; the engine creates the
 * Linear issue once, closes it when the Paperclip issue closes, and closes
 * the Paperclip issue when the Linear issue closes. Comments come back
 * through the comment import (ADR 0008).
 */

/** Where the Linear issue of a mirrored issue goes. */
export interface MirrorTarget {
  teamId: string;
  assigneeId?: string;
  labelId?: string;
  /** The Linear issue to create it under, as a sub-issue. */
  parentId?: string;
}

/** One kind of Paperclip issue that gets a Linear issue. */
export interface MirrorRule {
  /** Stored on each record; never rename a rule that has records. */
  readonly name: string;
  /** The team of a record that has no `teamId`. */
  readonly defaultTeamId?: string;
  /** True while the issue belongs in Linear under this rule. */
  matches(issue: Issue): boolean;
  /** Where the Linear issue goes; null skips the issue in this sync. */
  target(deps: MirrorDeps, issue: Issue): Promise<MirrorTarget | null>;
  /** The Linear id of the issue's mirror, the same on every call. */
  linearId(companyId: string, paperclipIssueId: string): string;
  /** The Linear description. */
  description(issue: Issue, paperclipUrl?: string): string;
  /** A rule's own step for a linked mirror that is open on both sides; null when it does nothing. */
  onOpenLinked?(deps: MirrorDeps, issue: Issue, record: MirrorRecord, now: number): Promise<MirrorOutcome | null>;
  /**
   * Called for an issue that has no record and that no rule matches, so the
   * rule can say once why it skipped an issue that asked for Linear.
   */
  noteSkipped?(deps: MirrorDeps, issue: Issue): Promise<void>;
  /**
   * True when a pending record cannot be created now and must wait with no
   * Linear call, for example when its team left the config.
   */
  parked?(deps: MirrorDeps, record: MirrorRecord): Promise<boolean>;
  /** True when a Linear comment by this author wakes the agent that created the issue. */
  wakes(author: { id: string } | null): boolean;
  /** The author's role, named in the imported comment. */
  role(author: { id: string; guest: boolean }): string;
}

/** The rules a config turns on, in order: the first match wins. */
export function mirrorRules(config: LinearConfig): MirrorRule[] {
  const rules: MirrorRule[] = [];
  if (config.ownerQueue) rules.push(ownerRule(config, config.ownerQueue));
  if (config.mirrorTeams) rules.push(teamRule(config, config.mirrorTeams));
  return rules;
}

/**
 * The Linear title of a mirrored issue: the Paperclip title, then the
 * Paperclip identifier in brackets, for example `Approve the budget [PCL-102]`.
 * The id at the end keeps the title readable and lets a tool find the
 * Paperclip issue (DIL-1164).
 */
export function mirrorTitle(issue: Pick<Issue, "title" | "identifier">): string {
  return issue.identifier ? `${issue.title} [${issue.identifier}]` : issue.title;
}

/** The rule of a record, when the config still turns it on. */
export function ruleFor(record: MirrorRecord, config: LinearConfig): MirrorRule | null {
  return mirrorRules(config).find((rule) => rule.name === recordRule(record)) ?? null;
}

/** Paperclip events that can make an issue a mirrored issue, or change one. */
export const MIRROR_EVENTS = ["issue.created", "issue.updated"] as const;

/** Paperclip statuses of an open issue; the reconcile job lists each one. */
export const OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
/** Issues read from Paperclip in one list call. */
export const MIRROR_PAGE = 100;
/** The most pages one run reads for one status, so a runaway list stops. */
export const MIRROR_MAX_PAGES = 20;
/** The most Linear issues one run creates for one company, to stay under Linear's rate limit. */
export const MIRROR_CREATE_LIMIT = 50;

/**
 * Failed creates for one mirrored issue before the plugin slows down.
 * Linear's error for an id that is taken is not documented, so the plugin
 * cannot tell it from a wrong team or label in the config. It never gives up
 * for good: after this many failures it tries once in `CREATE_BACKOFF_MS`,
 * and a config change starts the count again. A rate-limit refusal does not
 * count.
 */
export const MAX_CREATE_ATTEMPTS = 3;
/** The wait between creates after `MAX_CREATE_ATTEMPTS` failures. */
export const CREATE_BACKOFF_MS = 24 * 60 * 60 * 1000;

const CLOSED_LINEAR = new Set(["completed", "canceled"]);

export interface MirrorDeps {
  ctx: PluginContext;
  linear: LinearApi;
  companyId: string;
  config: LinearConfig;
}

export type MirrorOutcome =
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
 * Bring one Paperclip issue's mirror in line: create the Linear issue for a
 * new mirrored issue, close it when the Paperclip issue closes, and run the
 * rule's own step. Safe to call again with the same issue: every write is
 * recorded before it is made.
 *
 * Two calls for one issue in this worker do not run at the same time; the
 * second returns `busy`, and the next reconcile run picks up what it missed.
 */
export async function syncMirror(deps: MirrorDeps, issue: Issue, now = Date.now()): Promise<MirrorOutcome> {
  const rules = mirrorRules(deps.config);
  if (rules.length === 0) return "off";
  if (inSync.has(issue.id)) return "busy";
  inSync.add(issue.id);
  try {
    return await sync(deps, rules, issue, now);
  } finally {
    inSync.delete(issue.id);
  }
}

async function sync(deps: MirrorDeps, rules: MirrorRule[], issue: Issue, now: number): Promise<MirrorOutcome> {
  const { ctx, linear } = deps;
  let mirror = (await ctx.state.get(ownerMirrorKey(issue.id))) as MirrorRecord | null;
  if (!mirror) {
    const rule = rules.find((r) => r.matches(issue));
    if (rule) return createMirror(deps, rule, issue, null, now);
    for (const r of rules) await r.noteSkipped?.(deps, issue);
    return "not_owner_item";
  }
  // A record keeps its rule. When the config turns the rule off, the record waits.
  const rule = rules.find((r) => r.name === recordRule(mirror!));
  if (!rule) return "off";
  if (mirror.status === "pending") {
    // The rule cannot create it now (its team left the config): wait with no
    // Linear call. The record stays, because an earlier create may have
    // reached Linear; it is checked when the team is back.
    if (await rule.parked?.(deps, mirror)) return "waiting";
    // Creates failed often; wait, without a Linear call, until the backoff ends.
    if (mirror.retryAfter !== undefined && now < mirror.retryAfter && rule.matches(issue)) return "waiting";
    // An earlier create may have reached Linear and then failed to record.
    const ref = (await linear.issueRefs([mirror.linearIssueId])).get(mirror.linearIssueId);
    if (ref) {
      mirror = await markLinked(ctx, mirror, ref);
    } else if (!rule.matches(issue)) {
      await dropMirror(ctx, mirror);
      return "not_owner_item";
    } else {
      return createMirror(deps, rule, issue, mirror, now);
    }
  }

  // A linked mirror.
  if (issue.status === "done" || issue.status === "cancelled") {
    if (mirror.closed?.applied) return "unchanged";
    if (deps.config.mode === "observe") return observe(ctx, "close the mirrored issue in Linear", issue);
    const closed = mirror.closed ?? { by: "paperclip", status: issue.status, at: new Date(now).toISOString() };
    await ctx.state.set(ownerMirrorKey(issue.id), { ...mirror, closed } satisfies MirrorRecord);
    // Read the Linear state first: when the owner closed it in Linear, this is
    // the echo, and a retry after a failed move does not move it twice.
    const ref = (await linear.issueRefs([mirror.linearIssueId])).get(mirror.linearIssueId);
    if (ref && !CLOSED_LINEAR.has(ref.stateType ?? "")) {
      const teamId = mirror.teamId ?? rule.defaultTeamId;
      const stateId = teamId ? await teamState(linear, teamId, issue.status === "done" ? "completed" : "canceled") : null;
      if (stateId) await moveIssue(ctx, linear, mirror.linearIssueId, stateId);
      else ctx.logger.warn("The mirrored issue's team has no state for a closed issue", { teamId, status: issue.status, rule: rule.name });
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
    await ctx.state.set(ownerMirrorKey(issue.id), mirror satisfies MirrorRecord);
  }
  return (await rule.onOpenLinked?.(deps, issue, mirror, now)) ?? "unchanged";
}

/**
 * Create the Linear issue for a mirrored issue. The record, with the Linear
 * id, is written before the call. If the call fails after Linear made the
 * issue, the next sync finds the issue by that id and links it.
 */
async function createMirror(
  deps: MirrorDeps,
  rule: MirrorRule,
  issue: Issue,
  pending: MirrorRecord | null,
  now: number,
): Promise<MirrorOutcome> {
  const { ctx, linear, companyId, config } = deps;
  if (config.mode === "observe") return observe(ctx, `create a mirrored issue in Linear (${rule.name} rule)`, issue);
  let target = await rule.target(deps, issue);
  if (!target) return "not_owner_item";
  // A retry creates in the team the record chose, so a later close finds the
  // team's states. A relabel or a config change after the first try does not
  // move the issue; the label of the other team is dropped.
  if (pending?.teamId && target.teamId !== pending.teamId) {
    ctx.logger.warn("A pending mirrored issue now points at another team; creating it in the team of the first try", {
      paperclipIssueId: issue.id,
      rule: rule.name,
      teamId: pending.teamId,
      newTeamId: target.teamId,
    });
    const { labelId: _, ...rest } = target;
    target = { ...rest, teamId: pending.teamId };
  }
  let mirror = pending;
  if (!mirror) {
    mirror = {
      companyId,
      paperclipIssueId: issue.id,
      linearIssueId: rule.linearId(companyId, issue.id),
      status: "pending",
      rule: rule.name,
      teamId: target.teamId,
      createdAt: new Date(now).toISOString(),
    };
    await ctx.state.set(ownerMirrorKey(issue.id), mirror);
  }
  // Write the reverse link and the open-list entry also for a reused record:
  // a record that a race brought back can lack them, and then comments and
  // closes in Linear would find no Paperclip issue. Both writes are
  // idempotent.
  await ctx.state.set(ownerLinearKey(mirror.linearIssueId), { companyId, paperclipIssueId: issue.id } satisfies OwnerLinearLink);
  await editIndex(ctx, companyId, (ids) => (ids.includes(issue.id) ? ids : [...ids, issue.id]));
  let ref: LinearIssueRef;
  try {
    ref = await linear.createIssue({
      id: mirror.linearIssueId,
      teamId: target.teamId,
      title: mirrorTitle(issue),
      description: rule.description(issue, config.paperclipUrl),
      ...(target.assigneeId ? { assigneeId: target.assigneeId } : {}),
      ...(target.labelId ? { labelIds: [target.labelId] } : {}),
      ...(target.parentId ? { parentId: target.parentId } : {}),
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
    // A wrong team, assignee, label, or parent in the config, or an id that a
    // deleted or archived issue holds. The plugin cannot tell them apart, so
    // it slows down and never gives up for good.
    const attempts = (mirror.attempts ?? 0) + 1;
    const retryAfter = attempts >= MAX_CREATE_ATTEMPTS ? now + CREATE_BACKOFF_MS : undefined;
    await ctx.state.set(ownerMirrorKey(issue.id), { ...mirror, attempts, ...(retryAfter ? { retryAfter } : {}) } satisfies MirrorRecord);
    ctx.logger.error("Could not create a mirrored issue in Linear", {
      companyId,
      rule: rule.name,
      paperclipIssueId: issue.id,
      linearIssueId: mirror.linearIssueId,
      attempts,
      ...(retryAfter ? { retryAfter: new Date(retryAfter).toISOString() } : {}),
      error: String(error),
    });
    return "failed";
  }
  await markLinked(ctx, mirror, ref);
  ctx.logger.info("Created a mirrored issue in Linear", { companyId, rule: rule.name, paperclipIssueId: issue.id, linearIssue: ref.identifier });
  return pending ? "linked" : "created";
}

export type MirrorCloseOutcome = "unlinked" | "open" | "busy" | "unchanged" | "observed" | "closed_in_paperclip";

/** A Linear `Issue` data change delivery; `data` is the issue. */
export interface MirrorIssuePayload {
  type?: unknown;
  action?: string;
  data?: { id?: unknown };
  updatedFrom?: Record<string, unknown>;
}

/**
 * A Linear `Issue` update delivery whose state changed. When the issue is a
 * mirror that someone completed or canceled, close the Paperclip issue.
 */
export async function handleMirrorIssueEvent(deps: MirrorDeps, payload: MirrorIssuePayload): Promise<MirrorCloseOutcome> {
  const linearIssueId = payload.data?.id;
  if (typeof linearIssueId !== "string" || mirrorRules(deps.config).length === 0) return "unlinked";
  const link = (await deps.ctx.state.get(ownerLinearKey(linearIssueId))) as OwnerLinearLink | null;
  if (!link || link.companyId !== deps.companyId) return "unlinked";
  // Read the state from Linear, as the comment import reads the comment.
  const ref = (await deps.linear.issueRefs([linearIssueId])).get(linearIssueId);
  return closeFromLinear(deps, link.paperclipIssueId, ref?.stateType ?? null);
}

/**
 * Close the Paperclip issue of a mirror that is completed (done) or canceled
 * (cancelled) in Linear. The close is recorded first, so the Paperclip event
 * it causes does not move the Linear issue again.
 */
async function closeFromLinear(
  deps: MirrorDeps,
  paperclipIssueId: string,
  stateType: string | null,
  now = Date.now(),
): Promise<MirrorCloseOutcome> {
  const { ctx, companyId } = deps;
  const status = stateType === "completed" ? "done" : stateType === "canceled" ? "cancelled" : null;
  if (!status) return "open";
  if (inSync.has(paperclipIssueId)) return "busy";
  inSync.add(paperclipIssueId);
  try {
    const mirror = (await ctx.state.get(ownerMirrorKey(paperclipIssueId))) as MirrorRecord | null;
    if (!mirror || mirror.status !== "linked" || mirror.closed?.applied) return "unchanged";
    const issue = await ctx.issues.get(paperclipIssueId, companyId);
    if (!issue) return "unchanged";
    if (issue.status === "done" || issue.status === "cancelled") {
      // Closed on both sides already; the sync of the Paperclip close records it.
      return "unchanged";
    }
    if (deps.config.mode === "observe") return observe(ctx, "close a Paperclip issue closed in Linear", issue);
    const closed = { by: "linear" as const, status, at: new Date(now).toISOString() };
    await ctx.state.set(ownerMirrorKey(paperclipIssueId), { ...mirror, closed } satisfies MirrorRecord);
    await ctx.issues.update(paperclipIssueId, { status }, companyId);
    await closeApplied(ctx, { ...mirror, closed });
    return "closed_in_paperclip";
  } finally {
    inSync.delete(paperclipIssueId);
  }
}

export interface MirrorReport {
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
 * The mirror part of the reconcile job, for one company. Events arrive at
 * most once, so it lists the open Paperclip issues and creates the mirrors
 * that have no Linear issue (also the backfill when a rule is first turned
 * on). Then it checks each open mirror on both sides and closes or notes what
 * changed.
 */
export async function reconcileMirrors(deps: MirrorDeps, now: number): Promise<MirrorReport> {
  const { ctx, linear, companyId, config } = deps;
  const report: MirrorReport = {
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
  const rules = mirrorRules(config);
  if (rules.length === 0) return report;
  // Every create call counts against the limit: new ones, retries of pending
  // records, and failures, so a run of failing retries cannot go past it.
  // Every other sync that called Linear counts too: a pending record's
  // check, a close, and a note.
  let checks = 0;
  const spent = () =>
    report.created + report.linked + report.failed + report.observed + report.errors + report.closedInLinear + report.movedAway + checks;
  const NO_CALL = new Set<MirrorOutcome>(["created", "linked", "failed", "observed", "waiting", "off", "busy", "closed_in_linear", "moved_away_noted"]);
  const syncCounted = async (issue: Issue, pending: boolean) => {
    const outcome = await syncMirror(deps, issue, now);
    count(outcome);
    if (pending && !NO_CALL.has(outcome)) checks++;
  };
  const count = (outcome: MirrorOutcome | MirrorCloseOutcome) => {
    if (outcome === "created") report.created++;
    else if (outcome === "linked") report.linked++;
    else if (outcome === "failed") report.failed++;
    else if (outcome === "closed_in_linear") report.closedInLinear++;
    else if (outcome === "closed_in_paperclip") report.closedInPaperclip++;
    else if (outcome === "moved_away_noted") report.movedAway++;
    else if (outcome === "observed") report.observed++;
  };

  for (const status of OPEN_STATUSES) {
    for (let page = 0; page < MIRROR_MAX_PAGES; page++) {
      const issues = await ctx.issues.list({ companyId, status, limit: MIRROR_PAGE, offset: page * MIRROR_PAGE });
      for (const issue of issues) {
        if (!rules.some((rule) => rule.matches(issue))) {
          for (const rule of rules) await rule.noteSkipped?.(deps, issue);
          continue;
        }
        report.listed++;
        if (spent() >= MIRROR_CREATE_LIMIT) continue;
        try {
          const record = (await ctx.state.get(ownerMirrorKey(issue.id))) as MirrorRecord | null;
          await syncCounted(issue, record?.status === "pending");
        } catch (error) {
          report.errors++;
          ctx.logger.error("Mirror sync failed for an issue", { companyId, issueId: issue.id, error: String(error) });
          if (rateLimited(error)) return stopForRateLimit(ctx, companyId, report);
        }
      }
      if (issues.length < MIRROR_PAGE) break;
    }
  }

  const open = ((await ctx.state.get(ownerIndexKey(companyId))) as string[] | null) ?? [];
  const mirrors: MirrorRecord[] = [];
  for (const id of open) {
    const mirror = (await ctx.state.get(ownerMirrorKey(id))) as MirrorRecord | null;
    if (mirror) mirrors.push(mirror);
    else await editIndex(ctx, companyId, (ids) => ids.filter((x) => x !== id));
  }
  let refs: Map<string, LinearIssueRef>;
  try {
    refs = await linear.issueRefs(mirrors.filter((m) => m.status === "linked").map((m) => m.linearIssueId));
  } catch (error) {
    report.errors++;
    ctx.logger.error("Mirror reconcile could not read the Linear issues", { companyId, error: String(error) });
    return report;
  }
  for (const mirror of mirrors) {
    if (mirror.status === "pending" && spent() >= MIRROR_CREATE_LIMIT) continue;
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
        await syncCounted(issue, mirror.status === "pending");
      }
    } catch (error) {
      report.errors++;
      ctx.logger.error("Mirror check failed for a mirrored issue", { companyId, issueId: mirror.paperclipIssueId, error: String(error) });
      if (rateLimited(error)) return stopForRateLimit(ctx, companyId, report);
    }
  }
  return report;
}

function rateLimited(error: unknown): boolean {
  return error instanceof LinearError && error.rateLimited;
}

/** Linear refused a call for its rate limit: more calls in this run would be refused too. */
function stopForRateLimit(ctx: PluginContext, companyId: string, report: MirrorReport): MirrorReport {
  ctx.logger.warn("Linear rate limit; the owner queue stops this run for the company", { companyId });
  return report;
}

/**
 * Start the failed-create count again for a company's pending mirrors.
 * Called when the config changes: a fixed team, assignee, or label should
 * work at the next run, not after a day of backoff. Pending mirrors are on
 * the open list, so the list finds them all.
 */
export async function resetMirrorBackoff(ctx: PluginContext, companyId: string): Promise<number> {
  const ids = ((await ctx.state.get(ownerIndexKey(companyId))) as string[] | null) ?? [];
  let reset = 0;
  for (const id of ids) {
    // Claim the issue as a sync does, so a sync cannot drop the record
    // between this read and this write. An issue in a sync now is skipped;
    // that sync writes the record itself.
    if (inSync.has(id)) continue;
    inSync.add(id);
    try {
      const mirror = (await ctx.state.get(ownerMirrorKey(id))) as MirrorRecord | null;
      if (mirror?.status !== "pending" || (mirror.attempts === undefined && mirror.retryAfter === undefined)) continue;
      const { attempts: _a, retryAfter: _r, ...rest } = mirror;
      await ctx.state.set(ownerMirrorKey(id), rest satisfies MirrorRecord);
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
export async function mirroredIssueFor(
  ctx: PluginContext,
  companyId: string,
  linearIssueId: string,
): Promise<{ task: Issue; mirror: MirrorRecord } | null> {
  const link = (await ctx.state.get(ownerLinearKey(linearIssueId))) as OwnerLinearLink | null;
  if (!link || link.companyId !== companyId) return null;
  const mirror = (await ctx.state.get(ownerMirrorKey(link.paperclipIssueId))) as MirrorRecord | null;
  if (!mirror || mirror.linearIssueId !== linearIssueId) return null;
  const task = await ctx.issues.get(link.paperclipIssueId, companyId);
  return task ? { task, mirror } : null;
}

async function markLinked(ctx: PluginContext, mirror: MirrorRecord, ref: LinearIssueRef): Promise<MirrorRecord> {
  const linked: MirrorRecord = { ...mirror, status: "linked", identifier: ref.identifier, url: ref.url };
  await ctx.state.set(ownerMirrorKey(mirror.paperclipIssueId), linked);
  return linked;
}

/** Mark a close as written and take the mirror off the open list. */
async function closeApplied(ctx: PluginContext, mirror: MirrorRecord & { closed: NonNullable<MirrorRecord["closed"]> }): Promise<void> {
  await ctx.state.set(ownerMirrorKey(mirror.paperclipIssueId), { ...mirror, closed: { ...mirror.closed, applied: true } } satisfies MirrorRecord);
  await editIndex(ctx, mirror.companyId, (ids) => ids.filter((id) => id !== mirror.paperclipIssueId));
}

async function dropMirror(ctx: PluginContext, mirror: MirrorRecord): Promise<void> {
  await editIndex(ctx, mirror.companyId, (ids) => ids.filter((id) => id !== mirror.paperclipIssueId));
  await ctx.state.delete(ownerLinearKey(mirror.linearIssueId));
  await ctx.state.delete(ownerMirrorKey(mirror.paperclipIssueId));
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
