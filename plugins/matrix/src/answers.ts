import type { Issue } from "@paperclipai/plugin-sdk";
import { recordOnce } from "@ryanjdillon/paperclip-shared";
import { markOwnComment, type RelayDeps } from "./relay.js";
import { answerStepKey, answerWakesKey } from "./state.js";

/**
 * The Paperclip writes that record one answer of the owner: the owner's
 * comment and the wake of the asker. The tap path (`inbound.ts`) and the
 * decision queue (`queue.ts`) both use them, so an answer is recorded the
 * same way on each path.
 */

/** Write a comment as the owner, and remember it as the plugin's own. */
export async function ownerComment(deps: RelayDeps, issueId: string, body: string): Promise<string> {
  const comment = await deps.ctx.issues.createComment(issueId, body, deps.companyId, { actorUserId: deps.config.ownerUserId });
  await markOwnComment(deps.ctx, comment.id, new Date(deps.now).toISOString());
  return comment.id;
}

/**
 * The answer comment of one Matrix event, once. Its record stays when a later
 * step fails, so the retry does not write it again.
 */
export async function answerCommentOnce(deps: RelayDeps, matrixEventId: string, issueId: string, body: string): Promise<void> {
  const key = answerStepKey(matrixEventId, "comment");
  if ((await deps.ctx.state.get(key)) !== null) return;
  const commentId = await ownerComment(deps, issueId, body);
  await deps.ctx.state.set(key, commentId);
}

/** The comment that records an answer, so the Linear mirror shows it. */
export function answerComment(label: string | null, text: string | null): string {
  if (label && text) return `Owner answer: ${label}\n\n${text}`;
  return `Owner answer: ${label ?? text}`;
}

/** The most wakes that owner answers from Matrix start for one issue in an hour. */
export const ANSWER_WAKES_PER_HOUR = 6;
const HOUR_MS = 60 * 60_000;

/**
 * Wake the agent that asked an owner question. The question is assigned to
 * the owner, so the owner's comment wakes no agent, and the Linear copy of
 * the answer is the Linear app's and wakes nobody. `agents.invoke` can start
 * any company agent with any prompt, so the plugin invokes only the issue's
 * `createdByAgentId`, with a fixed prompt that names the issue and holds no
 * text from the owner: the agent reads the comment. The wake is recorded
 * before the call, so one Matrix event wakes at most once; a refused wake is
 * logged, not retried.
 */
export async function wakeAsker(deps: RelayDeps, matrixEventId: string, issue: Issue): Promise<boolean> {
  const { ctx, companyId, now } = deps;
  const agentId = issue.createdByAgentId;
  const meta = { issueId: issue.id, agentId, matrixEventId };
  if (!agentId) return false;
  if (!(await recordOnce(ctx.state, answerStepKey(matrixEventId, "wake"), new Date(now).toISOString()))) return false;
  const wakes = (((await ctx.state.get(answerWakesKey(issue.id))) as number[] | null) ?? []).filter((t) => now - t < HOUR_MS);
  if (wakes.length >= ANSWER_WAKES_PER_HOUR) {
    ctx.logger.warn("Owner answers woke this agent too often in the last hour; wrote the answer without a wake", meta);
    return false;
  }
  await ctx.state.set(answerWakesKey(issue.id), [...wakes, now]);
  const name = issue.identifier ?? issue.id;
  try {
    await ctx.agents.invoke(agentId, companyId, {
      reason: "Owner answered in Matrix",
      prompt: `The owner answered ${name} (issue id ${issue.id}) in Matrix. Read the newest comment on ${name} and continue.`,
    });
    return true;
  } catch (error) {
    ctx.logger.error("Paperclip refused to wake the agent of an owner question", { ...meta, error: String(error) });
    return false;
  }
}
