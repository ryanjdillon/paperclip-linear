import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import type { AskUserQuestionsAnswer, IssueThreadInteraction } from "@paperclipai/shared";
import { recordOnce } from "@ryanjdillon/paperclip-shared";
import { interactionView, isAddressedToOwner, isOpen, isOwnerQuestion, ownerQuestionView, type CardView } from "./cards.js";
import type { MatrixConfig } from "./config.js";
import { markOwnComment, sendCardResolved, sendOwnerQuestionResolved, type RelayDeps } from "./relay.js";
import { answerStepKey, answerWakesKey, matrixEventKey, sentKey } from "./state.js";

/**
 * The inbound side: messages from Hermes become Paperclip writes, attributed
 * to the owner. Each message acts once for its Matrix event id: the plugin
 * claims the id before the write, and gives the claim back when the write
 * fails, so the retry of Hermes can act.
 */

/** The owner's text for a lead. */
export interface OwnerMessage {
  type: "owner_message";
  lead: string;
  matrixEventId: string;
  text: string;
}

/** The owner's answer to a card or an owner question. */
export interface AnswerMessage {
  type: "answer";
  issueId: string;
  interactionId: string | null;
  choice: { index: number; label?: string } | null;
  text: string | null;
  matrixEventId: string;
}

export type InboundMessage = OwnerMessage | AnswerMessage;

/** The longest text the plugin accepts from Hermes. */
export const MAX_TEXT = 20_000;

/** Parse a message body; returns why it is not valid instead of throwing. */
export function parseInbound(body: unknown): { message: InboundMessage } | { problem: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { problem: "body is not an object" };
  const b = body as Record<string, unknown>;
  if (typeof b.matrixEventId !== "string" || b.matrixEventId === "" || b.matrixEventId.length > 255) {
    return { problem: "matrixEventId is required" };
  }
  if (b.type === "owner_message") {
    if (typeof b.lead !== "string" || b.lead === "") return { problem: "lead is required" };
    if (typeof b.text !== "string" || b.text.trim() === "") return { problem: "text is required" };
    if (b.text.length > MAX_TEXT) return { problem: "text is too long" };
    return { message: { type: "owner_message", lead: b.lead, matrixEventId: b.matrixEventId, text: b.text } };
  }
  if (b.type === "answer") {
    if (typeof b.issueId !== "string" || b.issueId === "") return { problem: "issueId is required" };
    const interactionId = b.interactionId ?? null;
    if (interactionId !== null && (typeof interactionId !== "string" || interactionId === "")) {
      return { problem: "interactionId must be a string or null" };
    }
    const choice = b.choice ?? null;
    if (choice !== null) {
      const index = (choice as { index?: unknown }).index;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 1) return { problem: "choice.index must be a positive integer" };
    }
    const text = b.text ?? null;
    if (text !== null && (typeof text !== "string" || text.length > MAX_TEXT)) return { problem: "text must be a string" };
    const trimmed = typeof text === "string" && text.trim() !== "" ? text : null;
    if (choice === null && trimmed === null) return { problem: "an answer needs a choice or a text" };
    return {
      message: {
        type: "answer",
        issueId: b.issueId,
        interactionId: interactionId as string | null,
        choice: choice as AnswerMessage["choice"],
        text: trimmed,
        matrixEventId: b.matrixEventId,
      },
    };
  }
  return { problem: "unknown type" };
}

export type InboundOutcome =
  | "relayed"
  | "unknown_lead"
  | "duplicate_event"
  | "not_found"
  | "not_for_owner"
  | "bad_choice"
  | "already_resolved"
  | "already_answered"
  | "answered"
  | "commented";

/** Outcomes that did nothing because the message cannot be acted on; Hermes must not retry them. */
export const REFUSED_OUTCOMES: readonly InboundOutcome[] = ["unknown_lead", "not_found", "not_for_owner", "bad_choice", "already_answered"];

/**
 * Act on one message once for its Matrix event id. A write that throws gives
 * the claim back and throws again, so the webhook answers 5xx and Hermes
 * sends the message again. The steps of an answer (resolve the card, write
 * the comment, wake the asker) each have a record under the event id, so a
 * retry does only the steps that are not done.
 */
export async function handleInbound(deps: RelayDeps, message: InboundMessage): Promise<InboundOutcome> {
  const { ctx } = deps;
  const key = matrixEventKey(message.matrixEventId);
  if (message.type === "owner_message" && !(message.lead in deps.config.leads)) return "unknown_lead";
  if (!(await recordOnce(ctx.state, key, { at: new Date(deps.now).toISOString(), type: message.type }))) return "duplicate_event";
  let outcome: InboundOutcome;
  try {
    outcome = message.type === "owner_message" ? await relayOwnerMessage(deps, message) : await answer(deps, message);
  } catch (error) {
    await ctx.state.delete(key);
    throw error;
  }
  // A refused message did nothing; a corrected one with the same event id can act.
  if (REFUSED_OUTCOMES.includes(outcome)) await ctx.state.delete(key);
  return outcome;
}

/** Write a comment as the owner, and remember it as the plugin's own. */
async function ownerComment(deps: RelayDeps, issueId: string, body: string): Promise<string> {
  const comment = await deps.ctx.issues.createComment(issueId, body, deps.companyId, { actorUserId: deps.config.ownerUserId });
  await markOwnComment(deps.ctx, comment.id, new Date(deps.now).toISOString());
  return comment.id;
}

/**
 * The answer comment of one Matrix event, once. Its record stays when a later
 * step fails, so the retry does not write it again.
 */
async function answerCommentOnce(deps: RelayDeps, matrixEventId: string, issueId: string, body: string): Promise<void> {
  const key = answerStepKey(matrixEventId, "comment");
  if ((await deps.ctx.state.get(key)) !== null) return;
  const commentId = await ownerComment(deps, issueId, body);
  await deps.ctx.state.set(key, commentId);
}

/**
 * The owner's text goes on the lead's chat issue as the owner's comment. A
 * human comment wakes the issue's assignee, the lead.
 */
async function relayOwnerMessage(deps: RelayDeps, message: OwnerMessage): Promise<InboundOutcome> {
  const lead = deps.config.leads[message.lead];
  await ownerComment(deps, lead.chatIssueId, message.text);
  return "relayed";
}

/** The comment that records an answer, so the Linear mirror shows it. */
export function answerComment(label: string | null, text: string | null): string {
  if (label && text) return `Owner answer: ${label}\n\n${text}`;
  return `Owner answer: ${label ?? text}`;
}

/** The option label for a choice, from the card as Paperclip has it now; undefined for a bad index. */
function chosenLabel(view: CardView, choice: AnswerMessage["choice"]): string | null | undefined {
  if (!choice) return null;
  return view.options.find((o) => o.index === choice.index)?.label;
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
async function wakeAsker(deps: RelayDeps, matrixEventId: string, issue: Issue): Promise<boolean> {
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

async function answer(deps: RelayDeps, message: AnswerMessage): Promise<InboundOutcome> {
  const { ctx, companyId, config } = deps;
  const issue = await ctx.issues.get(message.issueId, companyId);
  if (!issue) return "not_found";
  const commented = (await ctx.state.get(answerStepKey(message.matrixEventId, "comment"))) !== null;
  // The plugin acts only on what it sent to the owner: a message cannot make
  // it answer a card or an issue that Hermes never showed.
  const subject = message.interactionId === null ? `owner-question:${issue.id}` as const : `card:${message.interactionId}` as const;
  if ((await ctx.state.get(sentKey(subject))) === null) return "not_found";
  if (message.interactionId === null) {
    // An owner question: the answer is the owner's comment on it.
    if (!isOwnerQuestion(issue, config.ownerUserId)) return "not_for_owner";
    const label = chosenLabel(ownerQuestionView(issue), message.choice);
    if (label === undefined) return "bad_choice";
    if (!commented && !isOpen(issue)) {
      await sendOwnerQuestionResolved(deps, issue.id, issue.status);
      return "already_resolved";
    }
    await answerCommentOnce(deps, message.matrixEventId, issue.id, answerComment(label, message.text));
    if (isOpen(issue)) await wakeAsker(deps, message.matrixEventId, issue);
    await sendOwnerQuestionResolved(deps, issue.id, label ?? message.text ?? "");
    return "commented";
  }
  const interaction = (await ctx.issues.listInteractions(issue.id, companyId)).find((i) => i.id === message.interactionId);
  if (!interaction) return "not_found";
  if (!isAddressedToOwner(interaction, config.ownerUserId)) return "not_for_owner";
  const view = interactionView(interaction, config.ownerUserId);
  const label = view ? chosenLabel(view, message.choice) : null;
  if (label === undefined) return "bad_choice";
  const resolvedKey = answerStepKey(message.matrixEventId, "resolved");
  // This event resolved the card before a later step failed: finish the
  // steps. The step record can be lost between the answer and its record,
  // so a card that holds this answer from the owner counts too.
  const resolvedHere =
    interaction.status !== "pending" &&
    ((await ctx.state.get(resolvedKey)) !== null ||
      (holdsThisAnswer(interaction, message, label, config.ownerUserId) &&
        !(await hasOwnerComment(deps, issue.id, answerComment(label, message.text)))));
  if (interaction.status !== "pending" && !resolvedHere) {
    await sendCardResolved(deps, interaction);
    return "already_resolved";
  }
  let resolved: IssueThreadInteraction | null = resolvedHere ? interaction : null;
  if (!resolvedHere && view?.answerable) {
    const result = await resolveCard(ctx, companyId, config, interaction, message, label);
    if (result && !result.applied) {
      // Someone answered first. The owner's answer did not count, so no
      // comment says it did; Hermes gets the real result.
      await sendCardResolved(deps, result.interaction);
      return "already_answered";
    }
    resolved = result?.interaction ?? null;
    if (resolved) await ctx.state.set(resolvedKey, resolved.status);
  }
  // The answer is first: a human comment can supersede a pending card. The
  // host stores the answer in the card and writes no comment of its own, so
  // this is the one answer comment, which the Linear plugin can forward.
  await answerCommentOnce(deps, message.matrixEventId, issue.id, answerComment(label, message.text));
  if (resolved) await sendCardResolved(deps, resolved);
  return resolved ? "answered" : "commented";
}

/** True when the issue has a comment by the owner with this text, for example the answer of an earlier tap. */
async function hasOwnerComment(deps: RelayDeps, issueId: string, body: string): Promise<boolean> {
  const comments = await deps.ctx.issues.listComments(issueId, deps.companyId);
  return comments.some((c) => c.authorUserId === deps.config.ownerUserId && c.body === body);
}

/**
 * True when a resolved card holds this message's answer from the owner: the
 * same summary for questions, the same action for a confirmation.
 */
function holdsThisAnswer(interaction: IssueThreadInteraction, message: AnswerMessage, label: string | null, ownerUserId: string): boolean {
  if (interaction.resolvedByUserId !== ownerUserId) return false;
  if (interaction.kind === "ask_user_questions") {
    return interaction.status === "answered" && interaction.result?.summaryMarkdown === answerComment(label, message.text);
  }
  if (interaction.kind === "request_confirmation" && message.choice) {
    // The card must store the whole answer: the outcome, and for a reject
    // the reason. An accept stores no text, so an accept with text cannot be
    // matched. A card without a stored result is matched only by the step
    // record, so a later tap cannot add a reason that the card never took.
    const result = interaction.result;
    if (!result) return false;
    if (message.choice.index === 1) return interaction.status === "accepted" && result.outcome === "accepted" && !message.text;
    return interaction.status === "rejected" && result.outcome === "rejected" && (result.reason?.trim() || null) === (message.text?.trim() || null);
  }
  return false;
}

/**
 * Resolve a card as the owner. Returns the host's result, or null when the
 * message cannot resolve the card; the comment then carries the answer.
 * `applied: false` means that the card was resolved before this call.
 */
async function resolveCard(
  ctx: PluginContext,
  companyId: string,
  config: MatrixConfig,
  interaction: IssueThreadInteraction,
  message: AnswerMessage,
  label: string | null,
): Promise<{ interaction: IssueThreadInteraction; applied: boolean } | null> {
  const actorUserId = config.ownerUserId;
  if (interaction.kind === "request_confirmation") {
    if (!message.choice) return null;
    const action = message.choice.index === 1 ? "accept" : "reject";
    const result = await ctx.issues.respondInteraction(
      interaction.issueId,
      interaction.id,
      { action, actorUserId, ...(action === "reject" && message.text ? { reason: message.text } : {}) },
      companyId,
    );
    return result;
  }
  if (interaction.kind === "ask_user_questions") {
    const [question] = interaction.payload.questions;
    const optionIds = message.choice ? [question.options[message.choice.index - 1].id] : [];
    const otherText = message.text && question.allowOther !== false ? message.text : null;
    if (optionIds.length === 0 && !otherText) return null;
    const answers: AskUserQuestionsAnswer[] = [{ questionId: question.id, optionIds, ...(otherText ? { otherText } : {}) }];
    const result = await ctx.issues.answerQuestions(
      interaction.issueId,
      interaction.id,
      // The host keeps the summary in the card's result; it writes no comment.
      { answers, summaryMarkdown: answerComment(label, message.text), actorUserId },
      companyId,
    );
    return result;
  }
  return null;
}
