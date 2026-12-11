import type { Issue } from "@paperclipai/plugin-sdk";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import type { CardKind, CardOption } from "./hermes.js";

/**
 * What the owner sees for a card, and how the owner's tap maps back to it.
 * The plugin builds the options from Paperclip each time, so the index of an
 * answer always means the same option as the index that Hermes showed.
 */
export interface CardView {
  kind: CardKind;
  prompt: string;
  options: CardOption[];
  multi: boolean;
  /**
   * True when one tap or one text can answer the card in Paperclip. A card
   * with more than one question goes to the owner to read, and is answered
   * in Paperclip.
   */
  answerable: boolean;
}

/** Interaction kinds that the plugin sends to the owner. */
const SUPPORTED_KINDS = ["ask_user_questions", "request_confirmation"] as const;

/**
 * True when a card waits on the owner: it names the owner as addressee, or
 * names no addressee (a card for any person in the company). A card for an
 * agent stays in Paperclip.
 */
export function isAddressedToOwner(interaction: IssueThreadInteraction, ownerUserId: string): boolean {
  if (interaction.addresseeUserId) return interaction.addresseeUserId === ownerUserId;
  return !interaction.addresseeAgentId;
}

/** The view of an interaction for the owner, or null when the plugin does not send it. */
export function interactionView(interaction: IssueThreadInteraction, ownerUserId: string): CardView | null {
  if (!(SUPPORTED_KINDS as readonly string[]).includes(interaction.kind)) return null;
  if (!isAddressedToOwner(interaction, ownerUserId)) return null;
  const title = interaction.title?.trim();
  if (interaction.kind === "request_confirmation") {
    const payload = interaction.payload;
    return {
      kind: "request_confirmation",
      prompt: joinText(title, payload.prompt, payload.detailsMarkdown),
      options: [
        { index: 1, label: payload.acceptLabel?.trim() || "Accept" },
        { index: 2, label: payload.rejectLabel?.trim() || "Reject" },
      ],
      multi: false,
      answerable: true,
    };
  }
  if (interaction.kind !== "ask_user_questions") return null;
  const questions = interaction.payload.questions ?? [];
  if (questions.length === 1) {
    const [question] = questions;
    return {
      kind: "ask_user_questions",
      prompt: joinText(title, question.prompt, question.helpText),
      options: question.options.map((option, i) => ({ index: i + 1, label: option.label })),
      multi: question.selectionMode === "multi",
      answerable: true,
    };
  }
  const list = questions.map((q, i) => `${i + 1}. ${q.prompt}`).join("\n");
  return {
    kind: "ask_user_questions",
    prompt: joinText(title, list, "This card has more than one question. Answer it in Paperclip."),
    options: [],
    multi: false,
    answerable: false,
  };
}

function joinText(...parts: Array<string | null | undefined>): string {
  return parts.map((p) => p?.trim()).filter(Boolean).join("\n\n");
}

/** The text that tells Hermes how a resolved interaction ended. */
export function resolvedAnswer(interaction: IssueThreadInteraction): string {
  if (interaction.kind === "ask_user_questions" && interaction.status === "answered") {
    const result = interaction.result;
    const labels: string[] = [];
    for (const answer of result?.answers ?? []) {
      const question = interaction.payload.questions.find((q) => q.id === answer.questionId);
      for (const id of answer.optionIds) labels.push(question?.options.find((o) => o.id === id)?.label ?? id);
      if (answer.otherText?.trim()) labels.push(answer.otherText.trim());
    }
    if (labels.length > 0) return labels.join(", ");
    return result?.summaryMarkdown?.trim() || "answered";
  }
  if (interaction.kind === "request_confirmation") {
    if (interaction.status === "accepted") return interaction.payload.acceptLabel?.trim() || "Accept";
    if (interaction.status === "rejected") {
      const label = interaction.payload.rejectLabel?.trim() || "Reject";
      const reason = interaction.result?.reason?.trim();
      return reason ? `${label}: ${reason}` : label;
    }
  }
  return interaction.status;
}

/** The issue fields that the owner-question rule reads. */
export type OwnerQuestionFields = Pick<Issue, "status" | "assigneeUserId" | "assigneeAgentId" | "createdByAgentId" | "description"> & {
  hiddenAt?: Date | string | null;
};

const QUESTION_LINE = /^\*\*Question:\*\*\s*(.+)$/m;
const OPTIONS_HEADING = /^\*\*Options:\*\*\s*$/m;
const NUMBERED = /^(\d+)\.\s+(.+)$/;

/**
 * True when an issue is an owner question in the owner-approval format
 * (paperclip-company `skills/owner-approval`): created by an agent, assigned
 * to the owner and to no agent, not hidden, with a `**Question:**` line and
 * an `**Options:**` list. The status is not checked; see `isOpen`.
 */
export function isOwnerQuestion(issue: OwnerQuestionFields, ownerUserId: string): boolean {
  if (!issue.createdByAgentId || issue.assigneeUserId !== ownerUserId || issue.assigneeAgentId) return false;
  if (issue.hiddenAt) return false;
  const description = issue.description ?? "";
  return QUESTION_LINE.test(description) && OPTIONS_HEADING.test(description);
}

/** True for an issue that is not done or cancelled. */
export function isOpen(issue: Pick<Issue, "status">): boolean {
  return issue.status !== "done" && issue.status !== "cancelled";
}

/**
 * The card of an owner question: the question line as the prompt, and the
 * numbered list under `**Options:**` as the options. The list ends at the
 * first line that is not blank and not a list item. The numbers in the text
 * are not trusted: the options get the indexes 1, 2, 3 in their order.
 */
export function ownerQuestionView(issue: Pick<Issue, "title" | "description">): CardView {
  const description = (issue.description ?? "").replace(/\r\n/g, "\n");
  const question = QUESTION_LINE.exec(description)?.[1]?.trim() || issue.title;
  const options: CardOption[] = [];
  const heading = OPTIONS_HEADING.exec(description);
  if (heading) {
    const lines = description.slice(heading.index + heading[0].length).split("\n");
    for (const line of lines) {
      if (line.trim() === "") continue;
      const item = NUMBERED.exec(line.trim());
      if (!item) break;
      options.push({ index: options.length + 1, label: item[2].trim() });
    }
  }
  return { kind: "owner_question", prompt: question, options, multi: false, answerable: true };
}
