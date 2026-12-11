import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { ruleFor, type MirrorDeps } from "./mirror.js";
import { ownerMirrorKey, type MirrorRecord } from "./mirror-state.js";
import { outboundKey } from "./status.js";

/**
 * Agent comments on a mirrored issue go to its Linear issue (ADR 0010). The
 * comment import (ADR 0008) brings people's Linear comments the other way;
 * together they make a thread on both sides.
 *
 * The loop guard has two halves. Only comments that an agent wrote go out:
 * a comment that the import added is the plugin's, and a person's Paperclip
 * comment is not sent. The plugin writes to Linear as the app, and the
 * import skips the app's comments.
 */

export type MirrorCommentOutcome = "ignored" | "unlinked" | "skipped" | "duplicate" | "observed" | "posted";

/** The outbound key of an agent comment sent to a mirrored issue. */
export const mirrorCommentOutbound = (paperclipCommentId: string) => `mirror-comment:${paperclipCommentId}`;

/** The text that the Linear comment starts with, so readers see where it came from. */
export const MIRROR_COMMENT_PREFIX = "From the Paperclip agent:";

/**
 * Post one Paperclip `issue.comment.created` event to the Linear issue of a
 * linked mirror, once. The outbound key is recorded before the call, so a
 * repeated event does not post twice; a post that fails after the record is
 * lost, as for the other outbound writes.
 */
export async function handleMirrorComment(deps: MirrorDeps, event: PluginEvent): Promise<MirrorCommentOutcome> {
  const { ctx, linear, companyId, config } = deps;
  if (event.eventType !== "issue.comment.created" || !event.entityId) return "ignored";
  if (event.actorType !== "agent") return "skipped";
  const record = (await ctx.state.get(ownerMirrorKey(event.entityId))) as MirrorRecord | null;
  if (!record || record.companyId !== companyId) return "unlinked";
  if (record.status !== "linked") {
    ctx.logger.info("An agent commented on a mirrored issue that Linear has not confirmed; the comment stays in Paperclip", {
      issueId: event.entityId,
    });
    return "unlinked";
  }
  if (!ruleFor(record, config)) return "unlinked";
  // A closed mirror, or an owner item that went back to an agent, does not
  // wait on Linear any more; more comments there are noise.
  if (record.closed || record.movedAwayAt) return "skipped";
  const commentId = (event.payload as { commentId?: unknown } | undefined)?.commentId;
  const comments = await ctx.issues.listComments(event.entityId, companyId);
  const comment = typeof commentId === "string" ? comments.find((c) => c.id === commentId) : comments.at(-1);
  if (!comment?.body?.trim()) return "skipped";
  if (config.mode === "observe") {
    ctx.logger.info("Observe mode: would post an agent comment to a mirrored issue", { issueId: event.entityId, commentId: comment.id });
    return "observed";
  }
  const key = outboundKey(mirrorCommentOutbound(comment.id));
  if ((await ctx.state.get(key)) !== null) return "duplicate";
  await ctx.state.set(key, { at: event.occurredAt, linearIssueId: record.linearIssueId });
  await linear.createComment(record.linearIssueId, `${MIRROR_COMMENT_PREFIX}\n\n${comment.body}`);
  return "posted";
}
