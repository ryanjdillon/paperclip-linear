import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { LinearApi } from "./linear/api.js";

/**
 * Plugin state of mirrored issues (ADR 0009, ADR 0010). Every mirror rule
 * uses these keys. The key names date from the owner queue, the first rule,
 * and stay as they are so that records written before the rules existed
 * keep working.
 */

/** What the plugin remembers about one mirrored Paperclip issue. */
export interface MirrorRecord {
  companyId: string;
  paperclipIssueId: string;
  /** Chosen before the create call (the rule's `linearId`), so a retry finds or reuses it. */
  linearIssueId: string;
  /** `pending` until Linear confirms the issue. */
  status: "pending" | "linked";
  /**
   * The rule that made the record. A record without it is from the owner
   * queue, written before the rules existed. The rule never changes, so an
   * issue never gets a second Linear issue from another rule.
   */
  rule?: string;
  /** The Linear team of the issue; a record without it uses its rule's team. */
  teamId?: string;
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

/** The name of a record's rule; records from before the rules are the owner rule's. */
export function recordRule(record: MirrorRecord): string {
  return record.rule ?? "owner";
}

/** Paperclip issue id to its mirror record. */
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
 * Paperclip issue ids of a company's mirrored issues that are not closed.
 * Plugin state cannot be listed, so the reconcile job reads this list.
 */
export function ownerIndexKey(companyId: string) {
  return { scopeKind: "instance", stateKey: `owner-mirror-open:${companyId}` } as const;
}

/** The warnings logged about an issue that a rule skips, so each is logged once. */
export function mirrorWarnedKey(paperclipIssueId: string) {
  return { scopeKind: "instance", stateKey: `mirror-warned:${paperclipIssueId}` } as const;
}

/** Log what observe mode would do. */
export function observe(ctx: PluginContext, action: string, issue: Issue): "observed" {
  ctx.logger.info(`Observe mode: would ${action}`, { paperclipIssueId: issue.id, identifier: issue.identifier });
  return "observed";
}

/** Team state ids and label ids change rarely; one worker keeps them. */
const stateIds = new Map<string, string | null>();
const labelIds = new Map<string, string | null>();

/** The first workflow state of a type in a team, cached. */
export async function teamState(linear: LinearApi, teamId: string, type: "completed" | "canceled"): Promise<string | null> {
  const key = `${teamId}:${type}`;
  if (!stateIds.has(key) || stateIds.get(key) === null) stateIds.set(key, await linear.teamStateId(teamId, type));
  return stateIds.get(key) ?? null;
}

/**
 * The label to put on a mirrored issue: a configured id as it is, or the id
 * of a configured name, found in the team or the workspace. Null when the
 * config names no label, or no label has the name.
 */
export async function labelIdFor(
  ctx: PluginContext,
  linear: LinearApi,
  teamId: string,
  labelId: string | undefined,
  labelName: string | undefined,
): Promise<string | null> {
  if (labelId) return labelId;
  if (!labelName) return null;
  const key = `${teamId}:${labelName.toLowerCase()}`;
  if (!labelIds.has(key) || labelIds.get(key) === null) labelIds.set(key, await linear.labelIdByName(teamId, labelName));
  const id = labelIds.get(key) ?? null;
  if (!id) ctx.logger.warn("No Linear label has the configured label name; creating the mirrored issue without it", { labelName, teamId });
  return id;
}

/** Clear the worker caches; for tests. */
export function clearMirrorCaches(): void {
  stateIds.clear();
  labelIds.clear();
}
