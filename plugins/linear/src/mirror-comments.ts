import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { isImportedCommentBody } from "./comments.js";
import type { LinearConfig } from "./config.js";
import { ruleFor, type MirrorDeps } from "./mirror.js";
import { ownerMirrorKey, recordRule, type MirrorRecord } from "./mirror-state.js";
import { recordOnce } from "@ryanjdillon/paperclip-shared";
import { outboundKey } from "./status.js";

/**
 * Paperclip comments on a mirrored issue go to its Linear issue (ADR 0010).
 * The comment import (ADR 0008) brings people's Linear comments the other
 * way; together they make a thread on both sides.
 *
 * Two kinds of comment go out:
 *
 * - An agent's comment, on a mirror of any rule.
 * - The owner's answer on an owner item: a comment by the owner
 *   (`ownerQueue.paperclipUserId`), or by an actor in `ownerQueue.answerActorIds` (for example a relay that answers
 *   for the owner). The allowlist comes first, so a relay that comments as an
 *   agent is posted once, as an answer.
 *
 * The loop guard has two halves. A comment that the import added never goes
 * out: its actor is the plugin, and its text has the import's first line. The
 * plugin writes to Linear as the app, and the import skips the app's
 * comments.
 */

export type MirrorCommentOutcome = "ignored" | "unlinked" | "skipped" | "duplicate" | "observed" | "posted";

/**
 * The outbound key of a Paperclip comment sent to a mirrored issue. Both
 * kinds of comment use it, so one comment is posted once at most.
 */
export const mirrorCommentOutbound = (paperclipCommentId: string) => `mirror-comment:${paperclipCommentId}`;

/** The text that an agent's comment starts with in Linear, so readers see where it came from. */
export const MIRROR_COMMENT_PREFIX = "From the Paperclip agent:";

/** The text that the owner's answer starts with in Linear. */
export const OWNER_ANSWER_PREFIX = "Owner answer (in Paperclip):";

type CommentKind = "agent" | "answer";

/**
 * What a comment is, from its actor and the mirror's rule; null when it stays
 * in Paperclip. Answers are for owner items only: a team issue is agent work,
 * and people discuss it in Linear.
 */
function commentKind(event: PluginEvent, record: MirrorRecord, config: LinearConfig): CommentKind | null {
  if (recordRule(record) === "owner") {
    const queue = config.ownerQueue;
    if (event.actorId && (queue?.answerActorIds ?? []).includes(event.actorId)) return "answer";
    // Only the owner's own comment is an answer; other people's stay in Paperclip.
    if (event.actorType === "user" && queue && event.actorId === queue.paperclipUserId) return "answer";
  }
  return event.actorType === "agent" ? "agent" : null;
}

/**
 * Post one Paperclip `issue.comment.created` event to the Linear issue of a
 * linked mirror, once. The outbound key is recorded before the call, so a
 * repeated event does not post twice; a post that fails after the record is
 * lost, as for the other outbound writes.
 */
export async function handleMirrorComment(deps: MirrorDeps, event: PluginEvent): Promise<MirrorCommentOutcome> {
  const { ctx, linear, companyId, config } = deps;
  if (event.eventType !== "issue.comment.created" || !event.entityId) return "ignored";
  const record = (await ctx.state.get(ownerMirrorKey(event.entityId))) as MirrorRecord | null;
  if (!record || record.companyId !== companyId) return "unlinked";
  const kind = commentKind(event, record, config);
  if (!kind) return "skipped";
  if (record.status !== "linked") {
    ctx.logger.info("A comment on a mirrored issue that Linear has not confirmed stays in Paperclip", {
      issueId: event.entityId,
      kind,
    });
    return "unlinked";
  }
  if (!ruleFor(record, config)) return "unlinked";
  // A closed mirror, or an owner item that went back to an agent, does not
  // wait on Linear any more; more comments there are noise.
  if (record.closed || record.movedAwayAt) return "skipped";
  // Without the comment id, the newest comment can be another actor's; then
  // the kind and the outbound key would belong to the wrong comment.
  const commentId = (event.payload as { commentId?: unknown } | undefined)?.commentId;
  if (typeof commentId !== "string") return "skipped";
  const comments = await ctx.issues.listComments(event.entityId, companyId);
  const comment = comments.find((c) => c.id === commentId);
  if (!comment?.body?.trim()) return "skipped";
  // The import's own comment, whatever its actor: never send it back.
  if (isImportedCommentBody(comment.body)) {
    if (event.actorType !== "plugin") {
      ctx.logger.debug("Skipped a comment with the import's first line from an actor that is not the plugin", {
        issueId: event.entityId,
        commentId,
        actorType: event.actorType,
      });
    }
    return "skipped";
  }
  if (config.mode === "observe") {
    ctx.logger.info("Observe mode: would post a comment to a mirrored issue", { issueId: event.entityId, commentId: comment.id, kind });
    return "observed";
  }
  const key = outboundKey(mirrorCommentOutbound(comment.id));
  if (!(await recordOnce(ctx.state, key, { at: event.occurredAt, linearIssueId: record.linearIssueId, kind }))) return "duplicate";
  const prefix = kind === "answer" ? OWNER_ANSWER_PREFIX : MIRROR_COMMENT_PREFIX;
  await linear.createComment(record.linearIssueId, `${prefix}\n\n${comment.body}`);
  return "posted";
}
