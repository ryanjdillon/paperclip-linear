import { instanceKey, outboundKey } from "@ryanjdillon/paperclip-shared";

/**
 * Plugin-state keys. Plugin state cannot be listed, so every key is a known
 * name in the instance scope; the reconcile job reads the indexes below.
 */

/** The companies with a valid config, for the webhook and the reconcile job. */
export const COMPANIES_KEY = instanceKey("matrix-companies");

/** When the plugin was first configured for a company; the reconcile job sends nothing older. */
export const sinceKey = (companyId: string) => instanceKey(`matrix-since:${companyId}`);

/** The cards sent and not yet resolved, for each company: the reconcile job checks them. */
export const openCardsKey = (companyId: string) => instanceKey(`matrix-open-cards:${companyId}`);

/** A comment that this plugin wrote; its `issue.comment.created` event is never relayed. */
export const ownCommentKey = (commentId: string) => instanceKey(`matrix-own-comment:${commentId}`);

/** The actor id that the host gives this plugin's comments (learned from the first one). */
export const SELF_ACTOR_KEY = instanceKey("matrix-self-actor-id");

/** A Matrix event that the plugin acted on; a second message with it does nothing. */
export const matrixEventKey = (matrixEventId: string) => instanceKey(`matrix-event:${matrixEventId}`);

/** One step of the answer of one Matrix event, done: the card resolved, the comment written, the wake. */
export const answerStepKey = (matrixEventId: string, step: "resolved" | "comment" | "wake") =>
  instanceKey(`matrix-event-${step}:${matrixEventId}`);

/** The times that owner answers from Matrix woke the agent of one issue, for the hourly limit. */
export const answerWakesKey = (issueId: string) => instanceKey(`matrix-answer-wakes:${issueId}`);

/** The decision queue of one lead's room (DIL-1158); see `queue.ts`. */
export const queueKey = (companyId: string, lead: string) => instanceKey(`matrix-queue:${companyId}:${lead}`);

/** The number of the last message sent for a queue; saved before each send. */
export const queueSeqKey = (companyId: string, lead: string) => instanceKey(`matrix-queue-seq:${companyId}:${lead}`);

/**
 * The owner's answer to a card, saved before the card write. When the write
 * worked and a later step did not, the next sync of the card writes the
 * missing `Owner answer:` comment and sends `card_resolved`.
 */
export const decisionIntentKey = (interactionId: string) => instanceKey(`matrix-decision-intent:${interactionId}`);

/** The cards of a company that have a saved intent, so that a stale one can be dropped. */
export const decisionIntentsKey = (companyId: string) => instanceKey(`matrix-decision-intents:${companyId}`);

/** One entry of the intent index. */
export interface IntentRef {
  issueId: string;
  interactionId: string;
}

/** The delivery-id prefix of inbound messages (dedupe). */
export const INBOUND_DELIVERY_PREFIX = "matrix-delivery";

/**
 * The sent-state of one outbound message: what it is about, in the form
 * `<kind>:<id>`. The same text also makes the delivery id, so a resend after
 * a lost record carries the delivery id that Hermes already has.
 */
export type OutboundSubject =
  | `comment:${string}`
  | `card:${string}`
  | `card-resolved:${string}`
  | `owner-question:${string}`
  | `owner-question-resolved:${string}`
  | `decision:${string}`
  | `queue-state:${string}`;

export const sentKey = (subject: OutboundSubject) => outboundKey("hermes", subject);

/** One card in the open-card index. */
export interface OpenCard {
  issueId: string;
  /** Null for an owner question. */
  interactionId: string | null;
}
