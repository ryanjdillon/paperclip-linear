import { signOwnerChat } from "./signing.js";

/** An outbound HTTP call; the worker passes `ctx.http.fetch`, tests pass a fake. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Messages from the plugin to Hermes (contract v1.3). */
export interface AgentMessage {
  type: "agent_message";
  lead: string;
  issueId: string;
  commentId: string;
  author: string;
  text: string;
}

export interface CardOption {
  index: number;
  label: string;
  /** A decision card only: the option's effect, on one line. */
  effect?: string;
  /** A decision card only: true for the option that the asker recommends. It is first. */
  recommended?: boolean;
}

/** The marker of a card that is the current decision of a queue (contract v1.3). */
export interface DecisionMarker {
  /** The decision id; the owner's answer names it. */
  id: string;
  /** The place of this decision in the queue run, from 1: "2 of 5". */
  position: number;
  total: number;
  /** Short context for the owner, or null. */
  context: string | null;
  /** True when the owner can answer in own words. */
  other: boolean;
}

export type CardKind = "ask_user_questions" | "request_confirmation" | "owner_question";

export interface CardMessage {
  type: "card";
  lead: string;
  issueId: string;
  interactionId: string | null;
  kind: CardKind;
  prompt: string;
  options: CardOption[];
  multi: boolean;
  /** Set only on the current decision of a queue. */
  decision?: DecisionMarker;
}

export interface CardResolvedMessage {
  type: "card_resolved";
  issueId: string;
  interactionId: string | null;
  answer: string;
}

/**
 * What happened to a lead room's decision queue (contract v1.3). Hermes
 * keeps `active` and `decisionId`: while the queue is active, each owner
 * message in the room answers that decision.
 */
export type QueueEvent = "started" | "resumed" | "paused" | "waiting" | "done" | "empty";

export interface QueueStateMessage {
  type: "queue_state";
  lead: string;
  active: boolean;
  /** The current decision while active, else null. */
  decisionId: string | null;
  event: QueueEvent;
  /** Decisions that wait, the current one included. */
  waiting: number;
  /** Decisions answered in this run of the queue. */
  decided: number;
}

export type OutboundMessage = AgentMessage | CardMessage | CardResolvedMessage | QueueStateMessage;

/**
 * What happened to one send:
 *
 * - `sent`: Hermes answered 2xx;
 * - `rejected`: Hermes answered 4xx, for example 401 for a bad signature.
 *   A retry with the same secret cannot pass, so there is none;
 * - `failed`: every attempt got a 5xx or a network error.
 */
export type SendResult = "sent" | "rejected" | "failed";

/** Waits between attempts after a 5xx or a network error. */
export const RETRY_DELAYS_MS = [1_000, 4_000];

export interface HermesClientOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  delaysMs?: number[];
}

/**
 * Sends signed messages to Hermes. Each attempt signs again with the current
 * time, under the same delivery id, so Hermes drops a copy that it already
 * has.
 */
export class HermesClient {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delaysMs: number[];

  constructor(
    private readonly fetch: Fetch,
    private readonly url: string,
    private readonly secret: () => Promise<string>,
    options: HermesClientOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.delaysMs = options.delaysMs ?? RETRY_DELAYS_MS;
  }

  async send(deliveryId: string, message: OutboundMessage): Promise<{ result: SendResult; status?: number; error?: string }> {
    const body = JSON.stringify(message);
    const secret = await this.secret();
    let last: { status?: number; error?: string } = {};
    for (let attempt = 0; attempt <= this.delaysMs.length; attempt++) {
      if (attempt > 0) await this.sleep(this.delaysMs[attempt - 1]);
      try {
        const response = await this.fetch(this.url, {
          method: "POST",
          headers: signOwnerChat(body, secret, deliveryId, this.now()),
          body,
        });
        if (response.ok) return { result: "sent", status: response.status };
        if (response.status < 500) return { result: "rejected", status: response.status };
        last = { status: response.status };
      } catch (error) {
        last = { error: String(error) };
      }
    }
    return { result: "failed", ...last };
  }
}
