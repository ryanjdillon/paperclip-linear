import type { Issue, IssueComment } from "@paperclipai/plugin-sdk";
import type { AskUserQuestionsAnswer, AskUserQuestionsInteraction, IssueThreadInteraction } from "@paperclipai/shared";
import { recordOnce } from "@ryanjdillon/paperclip-shared";
import { answerComment, answerCommentOnce, wakeAsker } from "./answers.js";
import { isAddressedToOwner, isOpen, isOwnerQuestion, ownerQuestionView } from "./cards.js";
import type { CardKind, CardOption, QueueEvent } from "./hermes.js";
import { addOpenCard, sendCardResolved, sendOnce, sendOwnerQuestionResolved, type RelayDeps, type SendOutcome } from "./relay.js";
import {
  answerStepKey,
  decisionIntentKey,
  decisionIntentsKey,
  queueKey,
  queueSeqKey,
  sentKey,
  type IntentRef,
  type OutboundSubject,
} from "./state.js";

/**
 * The decision queue of a lead room (DIL-1158). The owner gets one decision
 * at a time, answers it in plain text (`1`, `1, 2`, or own words), and then
 * gets the next one. No model is in the path: the queue is plugin state, and
 * the plugin parses each answer.
 *
 * - A decision is an owner question, a `request_confirmation` card, or one
 *   question of an `ask_user_questions` card. A card with more questions
 *   gives one decision for each question.
 * - The order is the deadline (an owner question's `**Deadline:**`; none is
 *   last), then the age, then the ids.
 * - Modes: `idle` (empty, and not paused), `active` (one decision is with
 *   the owner), `paused` (the owner sent `pause`; the room is chat). A new
 *   decision starts an idle queue. A paused queue starts only on `decide`; a
 *   new decision there gets one "N decisions waiting" notice.
 * - Each change is event driven: a Paperclip event, a message from Hermes,
 *   or the reconcile job (the backstop). There is no timer.
 */

export type QueueMode = "idle" | "active" | "paused";

/** One decision in a queue. The view is read from Paperclip each time it is sent. */
export interface QueueItem {
  id: string;
  kind: CardKind;
  issueId: string;
  interactionId: string | null;
  /** The question of an `ask_user_questions` card; else null. */
  questionId: string | null;
  /** Unix ms, or null for no deadline. */
  deadline: number | null;
  /** Unix ms. */
  createdAt: number;
  /** The question's place on its card, from 0. */
  part: number;
}

export interface QueueState {
  mode: QueueMode;
  items: QueueItem[];
  /** The decision with the owner, or null. */
  current: string | null;
  /** True when Hermes has the current decision. */
  currentSent: boolean;
  /** Decisions answered since the queue started; reset when it is empty. */
  runDecided: number;
  /** The newest answered decision ids, so that an open owner question is not queued again. */
  decided: string[];
  /** The answers of a split card, by interaction id, until its last question. */
  partials: Record<string, AskUserQuestionsAnswer[]>;
}

/** The most answered ids kept. */
export const MAX_DECIDED = 500;

/** The longest context that goes to the owner. */
export const MAX_CONTEXT = 300;

export function emptyQueue(): QueueState {
  return { mode: "idle", items: [], current: null, currentSent: false, runDecided: 0, decided: [], partials: {} };
}

/** The queue leads of the config. */
export function hasQueue(deps: RelayDeps, lead: string): boolean {
  return deps.config.queueLeads.includes(lead);
}

// Items ----------------------------------------------------------------------

const DEADLINE_LINE = /^\*\*Deadline:\*\*\s*(\d{4}-\d{2}-\d{2})\b/m;

function ms(value: Date | string | null | undefined): number {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/** The deadline of an owner question, as unix ms at the end of that day (UTC), or null. */
export function ownerQuestionDeadline(description: string | null | undefined): number | null {
  const match = DEADLINE_LINE.exec(description ?? "");
  if (!match) return null;
  const t = Date.parse(`${match[1]}T23:59:59Z`);
  return Number.isNaN(t) ? null : t;
}

/** The decision of an open owner question. */
export function ownerQuestionItem(issue: Issue): QueueItem {
  return {
    id: `oq:${issue.id}`,
    kind: "owner_question",
    issueId: issue.id,
    interactionId: null,
    questionId: null,
    deadline: ownerQuestionDeadline(issue.description),
    createdAt: ms(issue.createdAt),
    part: 0,
  };
}

/** The decisions of a pending card: one for a confirmation, one for each question. */
export function interactionItems(interaction: IssueThreadInteraction): QueueItem[] {
  const base = { issueId: interaction.issueId, interactionId: interaction.id, deadline: null, createdAt: ms(interaction.createdAt) };
  if (interaction.kind === "request_confirmation") {
    return [{ ...base, id: `conf:${interaction.id}`, kind: "request_confirmation", questionId: null, part: 0 }];
  }
  if (interaction.kind !== "ask_user_questions") return [];
  return (interaction.payload.questions ?? []).map((q, part) => ({
    ...base,
    id: `ask:${interaction.id}:${q.id}`,
    kind: "ask_user_questions" as const,
    questionId: q.id,
    part,
  }));
}

function compareItems(a: QueueItem, b: QueueItem): number {
  const da = a.deadline ?? Number.POSITIVE_INFINITY;
  const db = b.deadline ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da < db ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  const ka = `${a.issueId}\u0000${a.interactionId ?? ""}`;
  const kb = `${b.issueId}\u0000${b.interactionId ?? ""}`;
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.part - b.part;
}

// Views ----------------------------------------------------------------------

/** One option as the owner sees it in a decision. */
export interface DecisionOption extends CardOption {
  /** The text that the answer comment records. */
  answer: string;
  /** The Paperclip option id of a card question. */
  optionId?: string;
}

/** A decision as the owner sees it, read from Paperclip now. */
export interface DecisionView {
  kind: CardKind;
  prompt: string;
  context: string | null;
  options: DecisionOption[];
  multi: boolean;
  /** True when the owner can answer in own words. */
  other: boolean;
}

const RECOMMENDED = /\s*\(recommended\)\s*/i;

function oneLine(text: string | null | undefined, max = MAX_CONTEXT): string | null {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The recommended options first, in their order; then the others. Indexes are 1, 2, 3 in the new order. */
function recommendedFirst(options: Array<Omit<DecisionOption, "index">>): DecisionOption[] {
  const ordered = [...options.filter((o) => o.recommended), ...options.filter((o) => !o.recommended)];
  return ordered.map((o, i) => ({ ...o, index: i + 1 }));
}

/**
 * An owner-approval option, `<option> (recommended): <its effect>`: the
 * label, the effect, and the recommended mark. The answer is the whole line,
 * as the tap path records it.
 */
function ownerQuestionOption(line: string): Omit<DecisionOption, "index"> {
  const colon = line.indexOf(": ");
  const head = colon > 0 ? line.slice(0, colon) : line;
  const effect = colon > 0 ? oneLine(line.slice(colon + 2), 200) : null;
  const recommended = RECOMMENDED.test(head);
  return {
    label: head.replace(RECOMMENDED, " ").trim() || head,
    ...(effect ? { effect } : {}),
    ...(recommended ? { recommended: true } : {}),
    answer: line,
  };
}

const CONTEXT_LINE = /^\*\*Context:\*\*\s*([\s\S]*?)(?:\n\s*\n|\n\*\*|$)/m;

/** True when the owner answered this issue already (`Owner answer:` by the owner), for example in Linear. */
function hasOwnerAnswer(comments: IssueComment[], ownerUserId: string): boolean {
  return comments.some((c) => c.authorUserId === ownerUserId && !c.deletedAt && c.body?.trimStart().startsWith("Owner answer:"));
}

export interface FoundDecision {
  view: DecisionView;
  issue?: Issue;
  interaction?: IssueThreadInteraction;
}

/** The view of a decision now, or null when it no longer waits on the owner. */
export async function decisionView(deps: RelayDeps, item: QueueItem): Promise<FoundDecision | null> {
  const { ctx, companyId, config } = deps;
  if (item.kind === "owner_question") {
    const issue = await ctx.issues.get(item.issueId, companyId);
    if (!issue || !isOwnerQuestion(issue, config.ownerUserId) || !isOpen(issue)) return null;
    if (hasOwnerAnswer(await ctx.issues.listComments(issue.id, companyId), config.ownerUserId)) return null;
    const card = ownerQuestionView(issue);
    return {
      issue,
      view: {
        kind: "owner_question",
        prompt: card.prompt,
        context: oneLine(CONTEXT_LINE.exec((issue.description ?? "").replace(/\r\n/g, "\n"))?.[1]),
        options: recommendedFirst(card.options.map((o) => ownerQuestionOption(o.label))),
        multi: false,
        other: true,
      },
    };
  }
  const interaction = (await ctx.issues.listInteractions(item.issueId, companyId)).find((i) => i.id === item.interactionId);
  if (!interaction || interaction.status !== "pending" || !isAddressedToOwner(interaction, config.ownerUserId)) return null;
  const title = interaction.title?.trim() || null;
  if (interaction.kind === "request_confirmation" && item.kind === "request_confirmation") {
    const payload = interaction.payload;
    return {
      interaction,
      view: {
        kind: "request_confirmation",
        prompt: [title, payload.prompt?.trim()].filter(Boolean).join("\n\n"),
        context: oneLine(payload.detailsMarkdown),
        options: [
          { index: 1, label: payload.acceptLabel?.trim() || "Accept", answer: payload.acceptLabel?.trim() || "Accept" },
          { index: 2, label: payload.rejectLabel?.trim() || "Reject", answer: payload.rejectLabel?.trim() || "Reject" },
        ],
        multi: false,
        other: false,
      },
    };
  }
  if (interaction.kind !== "ask_user_questions" || item.kind !== "ask_user_questions") return null;
  const questions = interaction.payload.questions ?? [];
  const question = questions.find((q) => q.id === item.questionId);
  if (!question) return null;
  const setQuestion = interaction.payload.questionSet?.questions?.find((q) => q.id === question.id);
  const recommendedIds = new Set((setQuestion?.options ?? []).filter((o) => o.recommended).map((o) => o.id));
  // A `freeText` option is the host's placeholder for own words, not a choice.
  const choices = question.options.filter((o) => !o.freeText);
  const options = recommendedFirst(
    choices.map((o) => {
      const recommended = recommendedIds.has(o.id) || RECOMMENDED.test(o.label);
      const effect = oneLine(o.description, 200);
      return {
        label: o.label.replace(RECOMMENDED, " ").trim() || o.label,
        ...(effect ? { effect } : {}),
        ...(recommended ? { recommended: true } : {}),
        answer: o.label,
        optionId: o.id,
      };
    }),
  );
  const part = questions.length > 1 ? `Question ${item.part + 1} of ${questions.length} on one card.` : null;
  return {
    interaction,
    view: {
      kind: "ask_user_questions",
      prompt: question.prompt,
      context: oneLine([part, title, question.helpText].filter(Boolean).join(" ")),
      options,
      multi: question.selectionMode === "multi",
      // As Paperclip's validator: own words only when the card allows them.
      // A question with no choices takes own words, or it could not be answered.
      other: question.allowOther === true || question.options.some((o) => o.freeText) || options.length === 0,
    },
  };
}

// Answers --------------------------------------------------------------------

/** The option numbers of an answer: `1` or `1, 3`. */
export const OPTION_NUMBERS = /^\s*\d+(\s*,\s*\d+)*\s*$/;

export interface ParsedAnswer {
  options: DecisionOption[];
  text: string | null;
}

/**
 * Parse the owner's answer to a decision, deterministically. Numbers are
 * options when the decision has options; more than one only for a multi
 * question. Other text is the owner's own words, when the decision allows
 * them. Returns null for an answer that does not fit: the queue then waits.
 */
export function parseAnswer(view: DecisionView, choice: { index: number } | null, text: string | null): ParsedAnswer | null {
  const words = text?.trim() || null;
  let numbers: number[] | null = null;
  if (choice) numbers = [choice.index];
  else if (words && view.options.length > 0 && OPTION_NUMBERS.test(words)) numbers = words.split(",").map((n) => Number(n.trim()));
  if (numbers) {
    const unique = [...new Set(numbers)];
    if (unique.length > 1 && !view.multi) return null;
    const options = unique.map((n) => view.options.find((o) => o.index === n));
    if (options.some((o) => o === undefined)) return null;
    // A tap can carry words too (a reject reason); typed numbers carry none.
    return { options: options as DecisionOption[], text: choice ? words : null };
  }
  if (!words || !view.other) return null;
  return { options: [], text: words };
}

/** The label of an answer for the answer comment and for Hermes. */
function answerLabel(parsed: ParsedAnswer): string | null {
  return parsed.options.length > 0 ? parsed.options.map((o) => o.answer).join(", ") : null;
}

/** The comment of a card with more than one question: one line for each question. */
export function splitCardComment(interaction: AskUserQuestionsInteraction, answers: AskUserQuestionsAnswer[]): string {
  const lines = interaction.payload.questions.map((q, i) => {
    const answer = answers.find((a) => a.questionId === q.id);
    const labels = (answer?.optionIds ?? []).map((id) => q.options.find((o) => o.id === id)?.label ?? id);
    if (answer?.otherText?.trim()) labels.push(answer.otherText.trim());
    return `${i + 1}. ${q.prompt.trim()}: ${labels.join(", ") || "(no answer)"}`;
  });
  return `Owner answer:\n\n${lines.join("\n")}`;
}

// State and lock -------------------------------------------------------------

const locks = new Map<string, Promise<void>>();

/**
 * Run `fn` on one lead's queue, one call at a time in this worker, and save
 * the state after it. A failure saves nothing.
 */
export async function withQueue<T>(deps: RelayDeps, lead: string, fn: (state: QueueState) => Promise<T>): Promise<T> {
  const name = `${deps.companyId}:${lead}`;
  const previous = locks.get(name) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const chained = previous.then(() => mine);
  locks.set(name, chained);
  await previous;
  try {
    const key = queueKey(deps.companyId, lead);
    const state = { ...emptyQueue(), ...(((await deps.ctx.state.get(key)) as QueueState | null) ?? {}) };
    const result = await fn(state);
    await deps.ctx.state.set(key, state);
    return result;
  } finally {
    release();
    if (locks.get(name) === chained) locks.delete(name);
  }
}

/** Read a queue without the lock (to find the lead of a decision). */
export async function readQueue(deps: RelayDeps, lead: string): Promise<QueueState> {
  return { ...emptyQueue(), ...(((await deps.ctx.state.get(queueKey(deps.companyId, lead))) as QueueState | null) ?? {}) };
}

// Sends ----------------------------------------------------------------------

/**
 * The number of the next message of a queue; each message gets a new
 * delivery id from it. The number is saved before the send, under its own
 * key, so a failure after a send never makes a later message reuse it.
 */
async function nextSeq(deps: RelayDeps, lead: string): Promise<number> {
  const key = queueSeqKey(deps.companyId, lead);
  const seq = (((await deps.ctx.state.get(key)) as number | null) ?? 0) + 1;
  await deps.ctx.state.set(key, seq);
  return seq;
}

async function sendQueueState(deps: RelayDeps, lead: string, state: QueueState, event: QueueEvent, decided = state.runDecided): Promise<SendOutcome> {
  const seq = await nextSeq(deps, lead);
  const active = state.mode === "active" && state.current !== null;
  return sendOnce(deps, `queue-state:${lead}:${seq}`, {
    type: "queue_state",
    lead,
    active,
    decisionId: active ? state.current : null,
    event,
    waiting: state.items.length,
    decided,
  });
}

/** End a run: the queue is empty. Hermes gets "done" (or "empty" after `decide`). */
async function finish(deps: RelayDeps, lead: string, state: QueueState, event: "done" | "empty"): Promise<void> {
  const decided = state.runDecided;
  state.mode = "idle";
  state.current = null;
  state.currentSent = false;
  state.runDecided = 0;
  await sendQueueState(deps, lead, state, event, decided);
}

/**
 * Send the current decision of an active queue, or the first one. A
 * decision that no longer waits on the owner is dropped. When none is left,
 * the run ends. `event` also sends a `queue_state` after the card.
 */
async function sendCurrent(
  deps: RelayDeps,
  lead: string,
  state: QueueState,
  opts: { event?: "started" | "resumed"; onEmpty: "done" | "empty" | "silent" },
): Promise<void> {
  for (;;) {
    if (state.items.length === 0) {
      if (opts.onEmpty === "silent") {
        Object.assign(state, { mode: "idle", current: null, currentSent: false, runDecided: 0 });
      } else {
        await finish(deps, lead, state, opts.onEmpty);
      }
      return;
    }
    const item = state.items.find((i) => i.id === state.current) ?? state.items[0];
    const found = await decisionView(deps, item);
    if (!found) {
      state.items = state.items.filter((i) => i.id !== item.id);
      if (state.current === item.id) state.current = null;
      continue;
    }
    state.current = item.id;
    const seq = await nextSeq(deps, lead);
    const { view } = found;
    const outcome = await sendOnce(deps, `decision:${lead}:${seq}`, {
      type: "card",
      lead,
      issueId: item.issueId,
      interactionId: item.interactionId,
      kind: view.kind,
      prompt: view.prompt,
      options: view.options.map(({ index, label, effect, recommended }) => ({
        index,
        label,
        ...(effect ? { effect } : {}),
        ...(recommended ? { recommended } : {}),
      })),
      multi: view.multi,
      decision: {
        id: item.id,
        position: state.runDecided + 1,
        total: state.runDecided + state.items.length,
        context: view.context,
        other: view.other,
      },
    });
    state.currentSent = outcome === "sent" || outcome === "already_sent";
    if (state.currentSent) {
      // The card is with the owner now: a tap on it is allowed, and the
      // reconcile job tells Hermes when it is resolved elsewhere.
      const subject: OutboundSubject = item.interactionId ? `card:${item.interactionId}` : `owner-question:${item.issueId}`;
      await recordOnce(deps.ctx.state, sentKey(subject), { at: new Date(deps.now).toISOString(), deliveryId: `decision:${lead}:${seq}` });
      await addOpenCard(deps.ctx, deps.companyId, { issueId: item.issueId, interactionId: item.interactionId });
      if (opts.event) await sendQueueState(deps, lead, state, opts.event);
    }
    return;
  }
}

// Operations -----------------------------------------------------------------

export type EnqueueOutcome = "queued" | "known" | "started" | "announced";

/**
 * Add the decisions of a card or an owner question to a lead's queue. An
 * idle queue starts; a paused one announces the new decisions once; an
 * active one whose card did not reach Hermes sends it again.
 */
export async function enqueue(deps: RelayDeps, lead: string, items: QueueItem[]): Promise<EnqueueOutcome> {
  return withQueue(deps, lead, async (state): Promise<EnqueueOutcome> => {
    const decided = new Set(state.decided);
    let fresh = items.filter(
      (item) =>
        !decided.has(item.id) &&
        !state.items.some((i) => i.id === item.id) &&
        !(item.interactionId && item.questionId && state.partials[item.interactionId]?.some((a) => a.questionId === item.questionId)),
    );
    if (state.mode === "paused" && fresh.length > 0) {
      // Announce only decisions that wait on the owner now, for example not
      // an owner question that has an answer in Linear.
      const live: QueueItem[] = [];
      for (const item of fresh) if (await decisionView(deps, item)) live.push(item);
      fresh = live;
    }
    if (fresh.length > 0) state.items = [...state.items, ...fresh].sort(compareItems);
    if (state.mode === "idle" && state.items.length > 0) {
      state.runDecided = 0;
      state.mode = "active";
      await sendCurrent(deps, lead, state, { event: "started", onEmpty: "silent" });
      return state.mode === "active" ? "started" : "known";
    }
    if (state.mode === "active" && (!state.current || !state.currentSent)) {
      await sendCurrent(deps, lead, state, { onEmpty: "done" });
      return fresh.length > 0 ? "queued" : "known";
    }
    if (state.mode === "paused" && fresh.length > 0) {
      await sendQueueState(deps, lead, state, "waiting");
      return "announced";
    }
    return fresh.length > 0 ? "queued" : "known";
  });
}

/**
 * Drop the decisions of a card or an owner question that no longer waits on
 * the owner (answered elsewhere, cancelled, closed). When the current one is
 * dropped, the next one goes to the owner.
 */
export async function dropDecisions(deps: RelayDeps, issueId: string, interactionId: string | null): Promise<number> {
  let dropped = 0;
  for (const lead of deps.config.queueLeads) {
    const peek = await readQueue(deps, lead);
    if (!peek.items.some((i) => matches(i, issueId, interactionId)) && !(interactionId && peek.partials[interactionId])) continue;
    dropped += await withQueue(deps, lead, async (state) => {
      const before = state.items.length;
      const currentGone = state.items.some((i) => i.id === state.current && matches(i, issueId, interactionId));
      state.items = state.items.filter((i) => !matches(i, issueId, interactionId));
      if (interactionId) delete state.partials[interactionId];
      if (currentGone) {
        state.current = null;
        state.currentSent = false;
        if (state.mode === "active") await sendCurrent(deps, lead, state, { onEmpty: "done" });
      }
      return before - state.items.length;
    });
  }
  return dropped;
}

function matches(item: QueueItem, issueId: string, interactionId: string | null): boolean {
  return item.issueId === issueId && item.interactionId === interactionId;
}

/** `pause`: the room is chat again. The current decision stays first. */
export async function pauseQueue(deps: RelayDeps, lead: string): Promise<"paused"> {
  return withQueue(deps, lead, async (state): Promise<"paused"> => {
    state.mode = "paused";
    state.currentSent = false;
    await sendQueueState(deps, lead, state, "paused");
    return "paused";
  });
}

/** `decide`: send the current decision again, or the first one; or say that none waits. */
export async function resumeQueue(deps: RelayDeps, lead: string): Promise<"resumed" | "empty"> {
  return withQueue(deps, lead, async (state): Promise<"resumed" | "empty"> => {
    if (state.mode !== "active") state.mode = "active";
    await sendCurrent(deps, lead, state, { event: "resumed", onEmpty: "empty" });
    return state.mode === "active" ? "resumed" : "empty";
  });
}

/** The lead whose queue has `decisionId` as its current decision. */
async function leadOfDecision(deps: RelayDeps, decisionId: string): Promise<string | undefined> {
  for (const lead of deps.config.queueLeads) {
    if ((await readQueue(deps, lead)).current === decisionId) return lead;
  }
  return undefined;
}

export type DecisionOutcome = "decided" | "not_current" | "bad_answer" | "already_resolved" | "already_answered";

/** What a recorded answer still needs after its Paperclip write; kept under the Matrix event id. */
interface AppliedAnswer {
  comment: string;
  resolved: string;
  /** False when the host answered the card before this answer (someone else did). */
  applied: boolean;
}

/**
 * The owner's answer to the current decision. The answer is recorded as on
 * the tap path: the card's answer (`answerQuestions` or
 * `respondInteraction`) or, for an owner question, the `Owner answer:`
 * comment and the wake of the asker; then `card_resolved`, and the next
 * decision. A split card collects its answers until its last question, then
 * answers the card once: `answerQuestions` resolves the whole card in one
 * call (Paperclip v2026.1117.0 has no partial answer).
 *
 * The Paperclip write is recorded under the Matrix event id, so a retry
 * after a failed later step does the later steps only.
 */
export async function answerDecision(
  deps: RelayDeps,
  message: { decisionId: string; matrixEventId: string; choice: { index: number } | null; text: string | null },
): Promise<DecisionOutcome> {
  const lead = await leadOfDecision(deps, message.decisionId);
  if (!lead) return "not_current";
  return withQueue(deps, lead, async (state): Promise<DecisionOutcome> => {
    // A paused or idle room is chat: no answer counts, also not a tap.
    if (state.mode !== "active" || state.current !== message.decisionId) return "not_current";
    const item = state.items.find((i) => i.id === message.decisionId);
    if (!item) return "not_current";
    const stepKey = answerStepKey(message.matrixEventId, "resolved");
    let applied = (await deps.ctx.state.get(stepKey)) as AppliedAnswer | null;
    let found: FoundDecision | null = null;
    if (!applied) {
      found = await decisionView(deps, item);
      if (!found) {
        // A card that this queue answered before a crash: finish its steps.
        const interaction = item.interactionId
          ? (await deps.ctx.issues.listInteractions(item.issueId, deps.companyId)).find((i) => i.id === item.interactionId)
          : undefined;
        const recovered = interaction ? await finishIntent(deps, interaction) : false;
        await advance(deps, lead, state, [item.id], recovered);
        return "already_resolved";
      }
      const parsed = parseAnswer(found.view, message.choice, message.text);
      if (!parsed) return "bad_answer";
      const outcome = await applyAnswer(deps, state, item, found, parsed);
      if (outcome === "collected") {
        await advance(deps, lead, state, [item.id], true);
        return "decided";
      }
      applied = outcome;
      await deps.ctx.state.set(stepKey, applied);
    }
    // The comment is once for each decision, so a recovery and a retry write one.
    if (applied.applied) await answerCommentOnce(deps, decisionStepId(item.id), item.issueId, applied.comment);
    if (item.kind === "owner_question") {
      const issue = found?.issue ?? (await deps.ctx.issues.get(item.issueId, deps.companyId));
      if (issue) await wakeAsker(deps, message.matrixEventId, issue);
      await sendOwnerQuestionResolved(deps, item.issueId, applied.resolved);
    } else {
      const interaction = (await deps.ctx.issues.listInteractions(item.issueId, deps.companyId)).find((i) => i.id === item.interactionId);
      if (interaction) await sendCardResolved(deps, interaction);
      if (item.interactionId) {
        delete state.partials[item.interactionId];
        await clearIntent(deps, item.interactionId);
      }
    }
    const ids = state.items.filter((i) => matches(i, item.issueId, item.interactionId)).map((i) => i.id);
    await advance(deps, lead, state, ids.includes(item.id) ? ids : [...ids, item.id], applied.applied, [item.id]);
    return applied.applied ? "decided" : "already_answered";
  });
}

/**
 * Remove answered or dead decisions, count the owner's answers, and send
 * the next decision of an active queue.
 */
async function advance(deps: RelayDeps, lead: string, state: QueueState, ids: string[], counted: boolean, countIds = ids): Promise<void> {
  state.items = state.items.filter((i) => !ids.includes(i.id));
  if (counted) {
    const known = new Set(state.decided);
    for (const id of countIds) {
      if (!known.has(id)) state.runDecided += 1;
    }
    state.decided = [...state.decided.filter((id) => !countIds.includes(id)), ...countIds].slice(-MAX_DECIDED);
  }
  if (state.current && ids.includes(state.current)) {
    state.current = null;
    state.currentSent = false;
  }
  if (state.mode === "active") await sendCurrent(deps, lead, state, { onEmpty: "done" });
}

/** Write one answer to Paperclip. "collected" for a split-card question that is not the last. */
async function applyAnswer(
  deps: RelayDeps,
  state: QueueState,
  item: QueueItem,
  found: FoundDecision,
  parsed: ParsedAnswer,
): Promise<AppliedAnswer | "collected"> {
  const { ctx, companyId, config } = deps;
  const actorUserId = config.ownerUserId;
  const label = answerLabel(parsed);
  if (item.kind === "owner_question") {
    // The answer of an owner question is the owner's comment.
    return { comment: answerComment(label, parsed.text), resolved: label ?? parsed.text ?? "", applied: true };
  }
  const interaction = found.interaction!;
  if (interaction.kind === "request_confirmation") {
    const action = parsed.options[0].index === 1 ? "accept" : "reject";
    const comment = answerComment(label, parsed.text);
    const reason = action === "reject" ? parsed.text?.trim() || null : null;
    await saveIntent(deps, interaction, { decisionId: item.id, issueId: item.issueId, comment, action, reason });
    const result = await ctx.issues.respondInteraction(
      interaction.issueId,
      interaction.id,
      { action, actorUserId, ...(action === "reject" && parsed.text ? { reason: parsed.text } : {}) },
      companyId,
    );
    if (!result.applied) await clearIntent(deps, interaction.id);
    return { comment, resolved: label ?? "", applied: result.applied };
  }
  const ask = interaction as AskUserQuestionsInteraction;
  const answer: AskUserQuestionsAnswer = {
    questionId: item.questionId!,
    optionIds: parsed.options.map((o) => o.optionId!).filter(Boolean),
    ...(parsed.text ? { otherText: parsed.text } : {}),
  };
  const collected = [...(state.partials[ask.id] ?? []).filter((a) => a.questionId !== answer.questionId), answer];
  const questions = ask.payload.questions;
  if (!questions.every((q) => collected.some((a) => a.questionId === q.id))) {
    state.partials[ask.id] = collected;
    return "collected";
  }
  const answers = questions.map((q) => collected.find((a) => a.questionId === q.id)!);
  const comment = questions.length === 1 ? answerComment(label, parsed.text) : splitCardComment(ask, answers);
  await saveIntent(deps, interaction, { decisionId: item.id, issueId: item.issueId, comment });
  const result = await ctx.issues.answerQuestions(interaction.issueId, interaction.id, { answers, summaryMarkdown: comment, actorUserId }, companyId);
  if (!result.applied) await clearIntent(deps, interaction.id);
  return { comment, resolved: comment, applied: result.applied };
}

/** The step id of a decision's answer comment: one comment for each decision. */
export function decisionStepId(decisionId: string): string {
  return `decision:${decisionId}`;
}

/** The owner's answer to a card, saved before the card write (`decisionIntentKey`). */
export interface DecisionIntent {
  decisionId: string;
  issueId: string;
  comment: string;
  /** A confirmation only. */
  action?: "accept" | "reject";
  /** A confirmation only: the reject reason, trimmed; null for none. */
  reason?: string | null;
}

async function saveIntent(deps: RelayDeps, interaction: IssueThreadInteraction, intent: DecisionIntent): Promise<void> {
  const index = decisionIntentsKey(deps.companyId);
  const refs = ((await deps.ctx.state.get(index)) as IntentRef[] | null) ?? [];
  if (!refs.some((r) => r.interactionId === interaction.id)) {
    await deps.ctx.state.set(index, [...refs, { issueId: interaction.issueId, interactionId: interaction.id }]);
  }
  await deps.ctx.state.set(decisionIntentKey(interaction.id), intent);
}

/** Delete the intent of a card and its index entry. */
export async function clearIntent(deps: RelayDeps, interactionId: string): Promise<void> {
  await deps.ctx.state.delete(decisionIntentKey(interactionId));
  const index = decisionIntentsKey(deps.companyId);
  const refs = ((await deps.ctx.state.get(index)) as IntentRef[] | null) ?? [];
  const rest = refs.filter((r) => r.interactionId !== interactionId);
  if (rest.length !== refs.length) await deps.ctx.state.set(index, rest);
}

/**
 * Drop the intents of an issue's cards that are gone from Paperclip: no
 * longer in `listInteractions`. A cancelled card is dropped by `finishIntent`.
 */
export async function dropStaleIntents(deps: RelayDeps, issueId: string, interactions: IssueThreadInteraction[]): Promise<number> {
  const refs = ((await deps.ctx.state.get(decisionIntentsKey(deps.companyId))) as IntentRef[] | null) ?? [];
  const present = new Set(interactions.map((i) => i.id));
  const stale = refs.filter((r) => r.issueId === issueId && !present.has(r.interactionId));
  for (const ref of stale) await clearIntent(deps, ref.interactionId);
  return stale.length;
}

/** The reject reason that a confirmation holds: trimmed, empty as null. */
function storedReason(interaction: IssueThreadInteraction): string | null {
  const result = interaction.result as { reason?: string | null } | null | undefined;
  return result?.reason?.trim() || null;
}

/**
 * Finish the steps of a card answer that a crash cut off: the card holds the
 * answer of the saved intent, and the answer comment or `card_resolved` may
 * be missing. Writes the `Owner answer:` comment once for the decision (the
 * same step as the answer path), sends `card_resolved`, and deletes the
 * intent. A card that holds another answer (another summary, another
 * action, or another reject reason), or that is cancelled, only loses the
 * intent. Returns true when the card holds this intent's answer.
 */
export async function finishIntent(deps: RelayDeps, interaction: IssueThreadInteraction): Promise<boolean> {
  const { ctx, config } = deps;
  if (interaction.status === "pending") return false;
  const intent = (await ctx.state.get(decisionIntentKey(interaction.id))) as DecisionIntent | null;
  if (!intent) return false;
  let ours = interaction.resolvedByUserId === config.ownerUserId;
  if (interaction.kind === "ask_user_questions") {
    ours &&= interaction.status === "answered" && interaction.result?.summaryMarkdown === intent.comment;
  } else if (interaction.kind === "request_confirmation") {
    ours &&=
      interaction.status === (intent.action === "accept" ? "accepted" : "rejected") &&
      (intent.action === "accept" || storedReason(interaction) === (intent.reason ?? null));
  } else {
    ours = false;
  }
  if (ours) {
    await answerCommentOnce(deps, decisionStepId(intent.decisionId), interaction.issueId, intent.comment);
    await sendCardResolved(deps, interaction);
    ctx.logger.info("Finished a decision answer that a failure cut off", { interactionId: interaction.id, decisionId: intent.decisionId });
  }
  await clearIntent(deps, interaction.id);
  return ours;
}
