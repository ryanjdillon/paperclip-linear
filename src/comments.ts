import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { LinearConfig } from "./config.js";
import { ORIGIN_KIND, sessionKey, taskKey, type SessionLink } from "./intake.js";
import type { LinearApi } from "./linear/api.js";
import { mirroredIssueFor, ruleFor, type MirrorRule } from "./mirror.js";
import type { MirrorRecord } from "./mirror-state.js";

/** The Comment actions the import acts on; the webhook ignores updates and removals. */
export const HANDLED_COMMENT_ACTIONS: readonly string[] = ["create"];

export type CommentOutcome =
  | "ignored"
  | "unlinked"
  | "duplicate_comment"
  | "by_app"
  | "not_human"
  | "session_thread"
  | "observed"
  | "failed"
  | "imported"
  | "imported_no_wake";

/** Comment wakes for one task in a rolling hour; later comments are added without a wake. */
export const COMMENT_WAKES_PER_HOUR = 6;
const HOUR_MS = 60 * 60 * 1000;

/** Task statuses Paperclip refuses to wake (host `requestWakeup`, v2026.1117.0). */
const UNWAKEABLE = ["backlog", "done", "cancelled"];

/** A Linear `Comment` data change delivery; `data` is the comment. */
export interface CommentPayload {
  type?: unknown;
  action?: string;
  data?: { id?: unknown; issueId?: unknown };
}

export interface CommentDeps {
  ctx: PluginContext;
  linear: LinearApi;
  companyId: string;
  config: LinearConfig;
}

/** Linear comment id to the Paperclip comment it was imported as. */
export function commentKey(linearCommentId: string) {
  return { scopeKind: "instance", stateKey: `linear-comment:${linearCommentId}` } as const;
}

/** When comment imports woke a task, for the loop guard. */
export function commentWakesKey(paperclipIssueId: string) {
  return { scopeKind: "instance", stateKey: `linear-comment-wakes:${paperclipIssueId}` } as const;
}

/** Linear comments that an import handles now, in this worker. */
const inImport = new Set<string>();

/**
 * Import a person's comment on a linked Linear issue as a comment on the
 * linked Paperclip task, and wake the task's agent (DIL-990, ADR 0008). A
 * mirrored issue (ADR 0009, ADR 0010) is linked too: the comment goes to its
 * Paperclip issue, and the mirror's rule says whose comment wakes the agent
 * that created that issue.
 *
 * The import skips these comments:
 * - on an issue with no routed Paperclip task and no owner item;
 * - already imported (the Linear comment id is recorded);
 * - written by this app: the plugin's activities and the agents' Linear
 *   writes both come from Paperclip already;
 * - with no Linear user, or by another app or a bot;
 * - in an agent session thread of this app: a reply there comes as a
 *   `prompted` session event, which intake forwards.
 *
 * The comment names its author, the author's Linear user id, and whether
 * the author delegated the issue: any member or guest of the workspace who
 * can see the issue reaches the agent this way.
 */
export async function handleCommentEvent(
  deps: CommentDeps,
  payload: CommentPayload,
  now = Date.now(),
): Promise<CommentOutcome> {
  const { ctx, linear, companyId, config } = deps;
  if (payload.action === undefined || !HANDLED_COMMENT_ACTIONS.includes(payload.action)) return "ignored";
  const commentId = payload.data?.id;
  const issueId = payload.data?.issueId;
  if (typeof commentId !== "string" || typeof issueId !== "string") return "ignored";

  // Find the link before a call to Linear: most comments are on issues that
  // are not linked.
  const linked = (await linkedTask(ctx, companyId, issueId)) ?? (await mirroredIssueFor(ctx, companyId, issueId));
  if (!linked) return "unlinked";
  const { task } = linked;
  // Claim the comment before the next await, as intake claims a session, so
  // two deliveries of one comment at the same time import it once.
  if (inImport.has(commentId)) return "duplicate_comment";
  inImport.add(commentId);
  try {
    if ((await ctx.state.get(commentKey(commentId))) !== null) return "duplicate_comment";
    const comment = await linear.comment(commentId);
    if (comment.byApp) return "by_app";
    // On a mirrored issue, a waking author's comment counts even when Linear
    // credits a bot: the owner can answer through a tool (Hermes) with a
    // personal API key, and it is not known whether Linear sets `botActor`
    // then. The plugin's own comments are by the app user and stop at
    // `byApp` above. A mirror whose rule the config no longer turns on gets
    // comments and no wakes.
    const rule = "link" in linked ? null : ruleFor(linked.mirror, config);
    const byWaker = rule !== null && rule.wakes(comment.author);
    if (!comment.author || comment.author.app || (comment.bot && !byWaker)) return "not_human";
    if (comment.inAppSessionThread) return "session_thread";
    if (config.mode === "observe") {
      ctx.logger.info("Observe mode: would import a Linear comment", { commentId, taskId: task.id });
      return "observed";
    }
    // Record the import before the write, so that no later call adds the
    // comment again. A write that fails is lost: Linear does not send the
    // delivery again once its id is recorded.
    const record = { taskId: task.id, at: new Date(now).toISOString() };
    await ctx.state.set(commentKey(commentId), record);
    const author = comment.author;
    const role = "link" in linked ? delegatedRole(author, linked.link) : mirrorRole(author, rule);
    const body = importedCommentBody(author.name, role, author.id, comment.url, comment.body);
    let created;
    try {
      created = await ctx.issues.createComment(task.id, body, companyId);
    } catch (error) {
      ctx.logger.error("Could not add a Linear comment to its Paperclip task", {
        commentId,
        url: comment.url,
        taskId: task.id,
        error: String(error),
      });
      return "failed";
    }
    await ctx.state.set(commentKey(commentId), { ...record, paperclipCommentId: created.id });
    let woken: boolean;
    if ("link" in linked) woken = await wakeForComment(ctx, companyId, task, commentId, now);
    else if (byWaker) woken = await wakeOwnerItemAgent(ctx, companyId, task, linked.mirror, commentId, now);
    else {
      // Only the rule's waking authors wake the agent; others' comments are added.
      ctx.logger.info("Added a comment to a mirrored issue without a wake", { commentId, taskId: task.id, rule: linked.mirror.rule ?? "owner" });
      woken = false;
    }
    return woken ? "imported" : "imported_no_wake";
  } finally {
    inImport.delete(commentId);
  }
}

/** The author's role on a delegated issue. */
function delegatedRole(author: { id: string; guest: boolean }, link: SessionLink): string {
  if (author.id === link.delegatedBy) return "delegated this issue";
  return author.guest ? "workspace guest, not the delegator" : "workspace member, not the delegator";
}

/** The author's role on a mirrored issue, as its rule names it. */
function mirrorRole(author: { id: string; guest: boolean }, rule: MirrorRule | null): string {
  if (rule) return rule.role(author);
  return author.guest ? "workspace guest" : "workspace member";
}

/**
 * The loop guard: false when the task had `COMMENT_WAKES_PER_HOUR` comment
 * wakes in the last hour; otherwise it records this wake and returns true.
 */
async function takeWake(ctx: PluginContext, task: Issue, meta: Record<string, unknown>, now: number): Promise<boolean> {
  const wakes = (((await ctx.state.get(commentWakesKey(task.id))) as number[] | null) ?? []).filter((t) => now - t < HOUR_MS);
  if (wakes.length >= COMMENT_WAKES_PER_HOUR) {
    ctx.logger.warn("Linear comments woke this task too often in the last hour; added the comment without a wake", {
      ...meta,
      limit: COMMENT_WAKES_PER_HOUR,
    });
    return false;
  }
  await ctx.state.set(commentWakesKey(task.id), [...wakes, now]);
  return true;
}

/**
 * Wake the agent that created an owner item, for the owner's comment only.
 * The issue is assigned to the owner, so the host has no agent to wake for
 * the issue (`requestWakeup` needs an assigned agent). The plugin invokes the
 * creating agent instead. `agents.invoke` can start any company agent with
 * any prompt, so the plugin invokes only the issue's `createdByAgentId`,
 * with a fixed prompt that names the issue and holds no comment text: the
 * agent reads the comment on the issue. A closed issue, or one that no agent
 * created, gets the comment and no wake.
 */
async function wakeOwnerItemAgent(
  ctx: PluginContext,
  companyId: string,
  task: Issue,
  mirror: MirrorRecord,
  commentId: string,
  now: number,
): Promise<boolean> {
  const agentId = task.createdByAgentId;
  const meta = { commentId, taskId: task.id, status: task.status, agentId };
  if (task.status === "done" || task.status === "cancelled" || !agentId) {
    ctx.logger.info("Added a Linear comment to an owner item without a wake", meta);
    return false;
  }
  if (!(await takeWake(ctx, task, meta, now))) return false;
  const name = task.identifier ?? task.id;
  try {
    await ctx.agents.invoke(agentId, companyId, {
      reason: "Owner answered in Linear",
      prompt: `The owner answered ${name} (issue id ${task.id}) in Linear (${mirror.identifier ?? mirror.linearIssueId}). Read the newest comment on ${name} and continue.`,
    });
    return true;
  } catch (error) {
    ctx.logger.error("Paperclip refused to wake the agent of an owner item", { ...meta, error: String(error) });
    return false;
  }
}

/**
 * Wake the task's agent for an imported comment. A comment the plugin writes
 * never wakes the assignee (SDK `PluginIssuesClient.createComment`). The
 * host refuses a wake for a backlog, done, or cancelled task, and for a task
 * with an open blocker. The loop guard allows `COMMENT_WAKES_PER_HOUR` wakes
 * for each task. Returns true when the host queued a wake.
 */
async function wakeForComment(ctx: PluginContext, companyId: string, task: Issue, commentId: string, now: number): Promise<boolean> {
  const meta = { commentId, taskId: task.id, status: task.status };
  if (UNWAKEABLE.includes(task.status)) {
    ctx.logger.info("Added a Linear comment to a task that is not woken in its status", meta);
    return false;
  }
  if (!(await takeWake(ctx, task, meta, now))) return false;
  try {
    const { queued } = await ctx.issues.requestWakeup(task.id, companyId, {
      reason: "Comment in Linear",
      idempotencyKey: `linear-comment:${commentId}`,
    });
    if (!queued) ctx.logger.warn("Paperclip did not queue a wake for a Linear comment", { ...meta, queued });
    return queued;
  } catch (error) {
    ctx.logger.error("Paperclip refused a wake for a Linear comment", { ...meta, error: String(error) });
    return false;
  }
}

/**
 * The Paperclip task routed from a Linear issue, and its session link.
 * Paperclip tasks keep the Linear issue id as their origin, so links made
 * before the import existed are found too. When the issue was delegated more
 * than once, the newest open task wins, then the newest closed one.
 */
async function linkedTask(
  ctx: PluginContext,
  companyId: string,
  linearIssueId: string,
): Promise<{ task: Issue; link: SessionLink } | null> {
  const tasks = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, originId: linearIssueId });
  const linked: Array<{ task: Issue; link: SessionLink }> = [];
  for (const task of tasks) {
    const sessionId = (await ctx.state.get(taskKey(task.id))) as string | null;
    if (!sessionId) continue;
    const link = (await ctx.state.get(sessionKey(sessionId))) as SessionLink | null;
    if (link?.status === "routed" && link.paperclipIssueId === task.id && link.linearIssueId === linearIssueId) {
      linked.push({ task, link });
    }
  }
  const closed = (t: Issue) => t.status === "done" || t.status === "cancelled";
  linked.sort((a, b) => Number(closed(a.task)) - Number(closed(b.task)) || time(b.task.createdAt) - time(a.task.createdAt));
  return linked[0] ?? null;
}

function time(value: Date | string | null | undefined): number {
  return value ? new Date(value).getTime() : 0;
}

/**
 * The Paperclip text of a comment imported from Linear. The first line names
 * the Linear author and the source, so readers and agents know where it came
 * from. `isImportedCommentBody` reads the same shape back.
 */
export function importedCommentBody(authorName: string, role: string, authorId: string, url: string, body: string): string {
  return `${authorName} (${role}; linear:${authorId}) commented in Linear (${url}):\n\n${body}`;
}

const IMPORTED_FIRST_LINE = /^[^\n]* \([^\n]*; linear:[^)\n]+\) commented in Linear \([^\n]*\):(\n|$)/;

/**
 * True for a Paperclip comment that the import added. The outbound paths use
 * it, so an imported comment never goes back to Linear, also when its actor
 * is on an allowlist.
 */
export function isImportedCommentBody(body: string): boolean {
  return IMPORTED_FIRST_LINE.test(body);
}
