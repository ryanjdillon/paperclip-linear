import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { LinearConfig } from "./config.js";
import { ORIGIN_KIND, sessionKey, taskKey, type SessionLink } from "./intake.js";
import type { LinearApi } from "./linear/api.js";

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
  | "imported";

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

/** Linear comments that an import handles now, in this worker. */
const inImport = new Set<string>();

/**
 * Import a person's comment on a linked Linear issue as a comment on the
 * linked Paperclip task, and wake the task's agent (DIL-990, ADR 0008).
 *
 * The import skips these comments:
 * - on an issue with no routed Paperclip task;
 * - already imported (the Linear comment id is recorded);
 * - written by this app: the plugin's activities and the agents' Linear
 *   writes both come from Paperclip already;
 * - with no Linear user, or by another app or a bot;
 * - in an agent session thread of this app: a reply there comes as a
 *   `prompted` session event, which intake forwards.
 */
export async function handleCommentEvent(deps: CommentDeps, payload: CommentPayload): Promise<CommentOutcome> {
  const { ctx, linear, companyId, config } = deps;
  if (payload.action === undefined || !HANDLED_COMMENT_ACTIONS.includes(payload.action)) return "ignored";
  const commentId = payload.data?.id;
  const issueId = payload.data?.issueId;
  if (typeof commentId !== "string" || typeof issueId !== "string") return "ignored";

  // Find the link before a call to Linear: most comments are on issues that
  // are not linked.
  const task = await linkedTask(ctx, companyId, issueId);
  if (!task) return "unlinked";
  // Claim the comment before the next await, as intake claims a session, so
  // two deliveries of one comment at the same time import it once.
  if (inImport.has(commentId)) return "duplicate_comment";
  inImport.add(commentId);
  try {
    if ((await ctx.state.get(commentKey(commentId))) !== null) return "duplicate_comment";
    const comment = await linear.comment(commentId);
    if (comment.byApp) return "by_app";
    if (!comment.author || comment.author.app || comment.bot) return "not_human";
    if (comment.inAppSessionThread) return "session_thread";
    if (config.mode === "observe") {
      ctx.logger.info("Observe mode: would import a Linear comment", { commentId, task: task.id });
      return "observed";
    }
    // Record the import before the write, so that no later call adds the
    // comment again. A write that fails is lost: Linear does not send the
    // delivery again once its id is recorded.
    const record = { taskId: task.id, at: new Date().toISOString() };
    await ctx.state.set(commentKey(commentId), record);
    const body = `${comment.author.name} commented in Linear (${comment.url}):\n\n${comment.body}`;
    const created = await ctx.issues.createComment(task.id, body, companyId);
    await ctx.state.set(commentKey(commentId), { ...record, paperclipCommentId: created.id });
    // A comment the plugin writes never wakes the assignee (SDK
    // `PluginIssuesClient.createComment`), so wake it here. A closed task
    // keeps the comment and is not woken.
    if (task.status !== "done" && task.status !== "cancelled") {
      await ctx.issues.requestWakeup(task.id, companyId, {
        reason: "Comment in Linear",
        idempotencyKey: `linear-comment:${commentId}`,
      });
    }
    return "imported";
  } finally {
    inImport.delete(commentId);
  }
}

/**
 * The Paperclip task routed from a Linear issue. Paperclip tasks keep the
 * Linear issue id as their origin, so links made before the import existed
 * are found too. When the issue was delegated more than once, the newest
 * open task wins, then the newest closed one.
 */
async function linkedTask(ctx: PluginContext, companyId: string, linearIssueId: string): Promise<Issue | null> {
  const tasks = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, originId: linearIssueId });
  const linked: Issue[] = [];
  for (const task of tasks) {
    const sessionId = (await ctx.state.get(taskKey(task.id))) as string | null;
    if (!sessionId) continue;
    const link = (await ctx.state.get(sessionKey(sessionId))) as SessionLink | null;
    if (link?.status === "routed" && link.paperclipIssueId === task.id) linked.push(task);
  }
  const closed = (t: Issue) => t.status === "done" || t.status === "cancelled";
  linked.sort((a, b) => Number(closed(a)) - Number(closed(b)) || time(b.createdAt) - time(a.createdAt));
  return linked[0] ?? null;
}

function time(value: Date | string | null | undefined): number {
  return value ? new Date(value).getTime() : 0;
}
