import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { AskUserQuestionsAnswer, IssueThreadInteraction } from "@paperclipai/shared";
import { recordOnce } from "@ryanjdillon/paperclip-shared";
import { interactionView, isAddressedToOwner, isOpen, isOwnerQuestion, ownerQuestionView, type CardView } from "./cards.js";
import type { MatrixConfig } from "./config.js";
import { markOwnComment, sendCardResolved, sendOwnerQuestionResolved, type RelayDeps } from "./relay.js";
import { matrixEventKey } from "./state.js";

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
  | "answered"
  | "commented";

/**
 * Act on one message once for its Matrix event id. A write that throws gives
 * the claim back and throws again, so the webhook answers 5xx and Hermes
 * sends the message again.
 */
export async function handleInbound(deps: RelayDeps, message: InboundMessage): Promise<InboundOutcome> {
  const { ctx } = deps;
  const key = matrixEventKey(message.matrixEventId);
  if (message.type === "owner_message" && !(message.lead in deps.config.leads)) return "unknown_lead";
  if (!(await recordOnce(ctx.state, key, { at: new Date(deps.now).toISOString(), type: message.type }))) return "duplicate_event";
  try {
    return message.type === "owner_message" ? await relayOwnerMessage(deps, message) : await answer(deps, message);
  } catch (error) {
    await ctx.state.delete(key);
    throw error;
  }
}

/** Write a comment as the owner, and remember it as the plugin's own. */
async function ownerComment(deps: RelayDeps, issueId: string, body: string): Promise<void> {
  const comment = await deps.ctx.issues.createComment(issueId, body, deps.companyId, { actorUserId: deps.config.ownerUserId });
  await markOwnComment(deps.ctx, comment.id, new Date(deps.now).toISOString());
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

async function answer(deps: RelayDeps, message: AnswerMessage): Promise<InboundOutcome> {
  const { ctx, companyId, config } = deps;
  const issue = await ctx.issues.get(message.issueId, companyId);
  if (!issue) return "not_found";
  if (message.interactionId === null) {
    // An owner question: the answer is the owner's comment on it.
    if (!isOwnerQuestion(issue, config.ownerUserId)) return "not_for_owner";
    const label = chosenLabel(ownerQuestionView(issue), message.choice);
    if (label === undefined) return "bad_choice";
    if (!isOpen(issue)) {
      await sendOwnerQuestionResolved(deps, issue.id, issue.status);
      return "already_resolved";
    }
    await ownerComment(deps, issue.id, answerComment(label, message.text));
    await sendOwnerQuestionResolved(deps, issue.id, label ?? message.text ?? "");
    return "commented";
  }
  const interaction = (await ctx.issues.listInteractions(issue.id, companyId)).find((i) => i.id === message.interactionId);
  if (!interaction) return "not_found";
  if (!isAddressedToOwner(interaction, config.ownerUserId)) return "not_for_owner";
  const view = interactionView(interaction, config.ownerUserId);
  const label = view ? chosenLabel(view, message.choice) : null;
  if (label === undefined) return "bad_choice";
  if (interaction.status !== "pending") {
    await sendCardResolved(deps, interaction);
    return "already_resolved";
  }
  const resolved = view?.answerable ? await resolveCard(ctx, companyId, config, interaction, message, label) : null;
  // The answer is first: a human comment can supersede a pending card.
  await ownerComment(deps, issue.id, answerComment(label, message.text));
  if (resolved) await sendCardResolved(deps, resolved);
  return resolved ? "answered" : "commented";
}

/**
 * Resolve a card as the owner. Returns the card after the call, or null
 * when the message cannot resolve it; the comment then carries the answer.
 */
async function resolveCard(
  ctx: PluginContext,
  companyId: string,
  config: MatrixConfig,
  interaction: IssueThreadInteraction,
  message: AnswerMessage,
  label: string | null,
): Promise<IssueThreadInteraction | null> {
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
    return result.interaction;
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
      { answers, summaryMarkdown: answerComment(label, message.text), actorUserId },
      companyId,
    );
    return result.interaction;
  }
  return null;
}
