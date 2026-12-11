import type { Issue, PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { recordOnce, stableUuid } from "@ryanjdillon/paperclip-shared";
import { interactionView, isOpen, isOwnerQuestion, ownerQuestionView, resolvedAnswer, type CardView } from "./cards.js";
import { leadForAgent, leadForChatIssue, type MatrixConfig } from "./config.js";
import type { HermesClient, OutboundMessage } from "./hermes.js";
import { dropDecisions, dropStaleIntents, enqueue, finishIntent, hasQueue, interactionItems, ownerQuestionItem, readQueue } from "./queue.js";
import { openCardsKey, ownCommentKey, SELF_ACTOR_KEY, sentKey, type OpenCard, type OutboundSubject } from "./state.js";

/**
 * The outbound side: Paperclip events become messages to Hermes. Each
 * message has a sent-state (`recordOnce`) under its subject, and a delivery
 * id made from the subject. A message is sent at most once while its record
 * stands; a send whose record was lost carries the delivery id that Hermes
 * already has, so Hermes drops it.
 */

export interface RelayDeps {
  ctx: PluginContext;
  companyId: string;
  config: MatrixConfig;
  hermes: HermesClient;
  now: number;
}

export type SendOutcome = "sent" | "already_sent" | "rejected" | "failed";

/** The delivery id of an outbound message; the same for each send of one subject. */
export function deliveryIdFor(companyId: string, subject: OutboundSubject): string {
  return stableUuid("paperclip-matrix", companyId, subject);
}

/**
 * Send one message once. The sent-state is recorded after Hermes answers
 * 2xx, so a send that failed is sent again by the next event or by the
 * reconcile job.
 */
export async function sendOnce(deps: RelayDeps, subject: OutboundSubject, message: OutboundMessage): Promise<SendOutcome> {
  const { ctx, companyId, hermes, now } = deps;
  const key = sentKey(subject);
  if ((await ctx.state.get(key)) !== null) return "already_sent";
  const deliveryId = deliveryIdFor(companyId, subject);
  const sent = await hermes.send(deliveryId, message);
  if (sent.result === "sent") {
    await recordOnce(ctx.state, key, { at: new Date(now).toISOString(), deliveryId });
    return "sent";
  }
  const meta = { companyId, subject, deliveryId, status: sent.status, error: sent.error };
  if (sent.result === "rejected") ctx.logger.error("Hermes refused a message; check the outbound secret and the URL", meta);
  else ctx.logger.warn("Could not send a message to Hermes; the reconcile job tries again", meta);
  return sent.result;
}

export async function addOpenCard(ctx: PluginContext, companyId: string, card: OpenCard): Promise<void> {
  const key = openCardsKey(companyId);
  const cards = ((await ctx.state.get(key)) as OpenCard[] | null) ?? [];
  if (cards.some((c) => c.issueId === card.issueId && c.interactionId === card.interactionId)) return;
  await ctx.state.set(key, [...cards, card]);
}

async function removeOpenCard(ctx: PluginContext, companyId: string, card: OpenCard): Promise<void> {
  const key = openCardsKey(companyId);
  const cards = ((await ctx.state.get(key)) as OpenCard[] | null) ?? [];
  const rest = cards.filter((c) => !(c.issueId === card.issueId && c.interactionId === card.interactionId));
  if (rest.length !== cards.length) await ctx.state.set(key, rest);
}

/** The open cards of a company, for the reconcile job. */
export async function openCards(ctx: PluginContext, companyId: string): Promise<OpenCard[]> {
  return ((await ctx.state.get(openCardsKey(companyId))) as OpenCard[] | null) ?? [];
}

/**
 * The lead whose room an issue's messages go to: the lead of a chat issue,
 * or the lead that asked an owner question. Other issues have no lead.
 */
export async function leadForIssue(deps: RelayDeps, issueId: string): Promise<{ lead?: string; issue?: Issue | null }> {
  const chatLead = leadForChatIssue(deps.config, issueId);
  if (chatLead) return { lead: chatLead };
  const issue = await deps.ctx.issues.get(issueId, deps.companyId);
  if (issue && isOwnerQuestion(issue, deps.config.ownerUserId)) return { lead: leadForAgent(deps.config, issue.createdByAgentId), issue };
  return { issue };
}

export type CommentOutcome =
  | "ignored"
  | "own_comment"
  | "plugin_comment"
  | "not_agent"
  | "not_relayed"
  | "missing"
  | "skipped"
  | SendOutcome;

/** Remember a comment that this plugin wrote, so its event is not relayed. */
export async function markOwnComment(ctx: PluginContext, commentId: string, at: string): Promise<void> {
  await ctx.state.set(ownCommentKey(commentId), at);
}

/**
 * The loop guard. The host gives every comment that a plugin writes the
 * actor type `plugin` and the plugin's install id as the actor, also when
 * the comment is attributed to the owner. So the author user id alone cannot
 * tell the owner's relayed text from the owner's own comment. The plugin
 * knows its comments by their ids, which it records when it writes them, and
 * learns its actor id from the first one. A comment by another plugin is not
 * relayed either: only agents' comments go to the owner.
 */
async function pluginCommentKind(ctx: PluginContext, event: PluginEvent, commentId: string): Promise<"own_comment" | "plugin_comment"> {
  const selfId = (await ctx.state.get(SELF_ACTOR_KEY)) as string | null;
  if (selfId && event.actorId === selfId) return "own_comment";
  if ((await ctx.state.get(ownCommentKey(commentId))) === null) return "plugin_comment";
  if (event.actorId && !selfId) {
    await ctx.state.set(SELF_ACTOR_KEY, event.actorId);
    ctx.logger.info("Learned the matrix plugin's actor id; add it to the Linear plugin's ownerQueue.answerActorIds", {
      actorId: event.actorId,
    });
  }
  return "own_comment";
}

/**
 * One `issue.comment.created` event. An agent's comment on a chat issue or
 * an owner question goes to the lead's room; then the issue's cards are
 * checked, because an agent posts a card with a comment.
 */
export async function handleCommentEvent(deps: RelayDeps, event: PluginEvent): Promise<CommentOutcome> {
  const issueId = event.entityId;
  const commentId = (event.payload as { commentId?: unknown } | undefined)?.commentId;
  if (!issueId || typeof commentId !== "string") return "ignored";
  if (event.actorType === "plugin") return pluginCommentKind(deps.ctx, event, commentId);
  if (event.actorType !== "agent") return "not_agent";
  const outcome = await relayComment(deps, issueId, commentId);
  await syncCards(deps, issueId);
  return outcome;
}

/** Send one agent comment to the lead's room, once. */
export async function relayComment(
  deps: RelayDeps,
  issueId: string,
  commentId: string,
  known?: { lead: string; comment: { id: string; body: string; authorAgentId: string | null; authorUserId: string | null } },
): Promise<CommentOutcome> {
  const { ctx, companyId, config } = deps;
  let lead = known?.lead;
  if (!lead) lead = (await leadForIssue(deps, issueId)).lead;
  if (!lead) return "not_relayed";
  const comment = known?.comment ?? (await ctx.issues.listComments(issueId, companyId)).find((c) => c.id === commentId);
  if (!comment) return "missing";
  // The fetched comment checks the event again: a comment with a user author
  // (the owner, or the plugin for the owner) never goes back to Hermes.
  if (comment.authorUserId || !comment.authorAgentId) return "skipped";
  if ((await ctx.state.get(ownCommentKey(comment.id))) !== null) return "own_comment";
  const text = comment.body?.trim();
  if (!text) return "skipped";
  return sendOnce(deps, `comment:${comment.id}`, {
    type: "agent_message",
    lead,
    issueId,
    commentId: comment.id,
    author: leadForAgent(config, comment.authorAgentId) ?? comment.authorAgentId,
    text,
  });
}

export interface CardReport {
  sent: number;
  resolved: number;
  failed: number;
  /** Cards whose decisions went to a decision queue. */
  queued: number;
}

/** The issues and cards that have decisions in a queue now. */
async function queuedSubjects(deps: RelayDeps): Promise<Set<string>> {
  const subjects = new Set<string>();
  for (const lead of deps.config.queueLeads) {
    const state = await readQueue(deps, lead);
    for (const item of state.items) subjects.add(item.interactionId ?? `issue:${item.issueId}`);
    for (const interactionId of Object.keys(state.partials)) subjects.add(interactionId);
  }
  return subjects;
}

/**
 * Send each new pending card on an issue that waits on the owner, and tell
 * Hermes about each sent card that is resolved now. The lead is the chat
 * issue's lead, else the lead of the agent that made the card, else the lead
 * of the issue's assignee.
 */
export async function syncCards(deps: RelayDeps, issueId: string): Promise<CardReport> {
  const { ctx, companyId, config } = deps;
  const report: CardReport = { sent: 0, resolved: 0, failed: 0, queued: 0 };
  const interactions = await ctx.issues.listInteractions(issueId, companyId);
  let issue: Issue | null | undefined;
  let queued: Set<string> | undefined;
  // An intent of a card that is gone from Paperclip can never finish.
  if (config.queueLeads.length > 0) await dropStaleIntents(deps, issueId, interactions);
  for (const interaction of interactions) {
    const view = interactionView(interaction, config.ownerUserId);
    if (!view) continue;
    if (interaction.status === "pending") {
      let lead = leadForChatIssue(config, issueId) ?? leadForAgent(config, interaction.createdByAgentId);
      if (!lead) {
        if (issue === undefined) issue = await ctx.issues.get(issueId, companyId);
        lead = leadForAgent(config, issue?.assigneeAgentId);
      }
      if (!lead) continue;
      if (hasQueue(deps, lead)) {
        // The lead's room has a decision queue: the card waits its turn.
        await enqueue(deps, lead, interactionItems(interaction));
        report.queued++;
        continue;
      }
      const outcome = await sendCard(deps, lead, issueId, interaction.id, view);
      if (outcome === "sent") report.sent++;
      if (outcome === "failed" || outcome === "rejected") report.failed++;
      continue;
    }
    const wasSent = (await ctx.state.get(sentKey(`card:${interaction.id}`))) !== null;
    // A decision answer that a failure cut off gets its comment first.
    if (wasSent) await finishIntent(deps, interaction);
    if (deps.config.queueLeads.length > 0) {
      queued ??= await queuedSubjects(deps);
      if (queued.has(interaction.id)) await dropDecisions(deps, issueId, interaction.id);
    }
    if (wasSent) {
      const outcome = await sendCardResolved(deps, interaction);
      if (outcome === "sent") report.resolved++;
      if (outcome === "failed" || outcome === "rejected") report.failed++;
    }
  }
  return report;
}

async function sendCard(deps: RelayDeps, lead: string, issueId: string, interactionId: string | null, view: CardView): Promise<SendOutcome> {
  const subject: OutboundSubject = interactionId ? `card:${interactionId}` : `owner-question:${issueId}`;
  const outcome = await sendOnce(deps, subject, {
    type: "card",
    lead,
    issueId,
    interactionId,
    kind: view.kind,
    prompt: view.prompt,
    options: view.options,
    multi: view.multi,
  });
  if (outcome === "sent") await addOpenCard(deps.ctx, deps.companyId, { issueId, interactionId });
  return outcome;
}

/** Tell Hermes that a card is resolved, once. */
export async function sendCardResolved(deps: RelayDeps, interaction: IssueThreadInteraction, answer = resolvedAnswer(interaction)): Promise<SendOutcome> {
  const outcome = await sendOnce(deps, `card-resolved:${interaction.id}`, {
    type: "card_resolved",
    issueId: interaction.issueId,
    interactionId: interaction.id,
    answer,
  });
  if (outcome === "sent" || outcome === "already_sent") {
    await removeOpenCard(deps.ctx, deps.companyId, { issueId: interaction.issueId, interactionId: interaction.id });
  }
  return outcome;
}

/** Tell Hermes that an owner question is resolved, once. */
export async function sendOwnerQuestionResolved(deps: RelayDeps, issueId: string, answer: string): Promise<SendOutcome> {
  const outcome = await sendOnce(deps, `owner-question-resolved:${issueId}`, {
    type: "card_resolved",
    issueId,
    interactionId: null,
    answer,
  });
  if (outcome === "sent" || outcome === "already_sent") await removeOpenCard(deps.ctx, deps.companyId, { issueId, interactionId: null });
  return outcome;
}

export type OwnerQuestionOutcome = "not_owner_question" | "no_lead" | "not_sent" | "queued" | SendOutcome;

/**
 * Send an open owner question as a card, once; and tell Hermes once when a
 * sent owner question is done or cancelled, or no longer waits on the owner
 * (for example, it was assigned to an agent).
 */
export async function syncOwnerQuestion(deps: RelayDeps, issue: Issue): Promise<OwnerQuestionOutcome> {
  const { ctx, config } = deps;
  const ownerQuestion = isOwnerQuestion(issue, config.ownerUserId);
  if (ownerQuestion && isOpen(issue)) {
    const lead = leadForAgent(config, issue.createdByAgentId);
    if (!lead) return "no_lead";
    if (hasQueue(deps, lead)) {
      await enqueue(deps, lead, [ownerQuestionItem(issue)]);
      return "queued";
    }
    return sendCard(deps, lead, issue.id, null, ownerQuestionView(issue));
  }
  if (config.queueLeads.length > 0 && (await queuedSubjects(deps)).has(`issue:${issue.id}`)) await dropDecisions(deps, issue.id, null);
  if ((await ctx.state.get(sentKey(`owner-question:${issue.id}`))) === null) return ownerQuestion ? "not_sent" : "not_owner_question";
  return sendOwnerQuestionResolved(deps, issue.id, isOpen(issue) ? "no longer with the owner" : issue.status);
}

/** One `issue.created` or `issue.updated` event: owner questions only. */
export async function handleIssueEvent(deps: RelayDeps, event: PluginEvent): Promise<OwnerQuestionOutcome | "ignored"> {
  if (!event.entityId) return "ignored";
  const issue = await deps.ctx.issues.get(event.entityId, deps.companyId);
  if (!issue) return "ignored";
  return syncOwnerQuestion(deps, issue);
}

/** One `agent.run.finished` event: check the cards of the run's issue. */
export async function handleRunFinished(deps: RelayDeps, event: PluginEvent): Promise<CardReport | "ignored"> {
  const issueId = (event.payload as { issueId?: unknown } | undefined)?.issueId;
  if (typeof issueId !== "string" || issueId === "") return "ignored";
  return syncCards(deps, issueId);
}
