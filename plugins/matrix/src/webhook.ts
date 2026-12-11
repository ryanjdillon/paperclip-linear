import type { PluginContext, PluginWebhookInput } from "@paperclipai/plugin-sdk";
import { instanceKey, recordDelivery, type SecretCache } from "@ryanjdillon/paperclip-shared";
import { parseConfig, type MatrixConfig } from "./config.js";
import { handleInbound, parseInbound, REFUSED_OUTCOMES, type InboundOutcome } from "./inbound.js";
import type { RelayDeps } from "./relay.js";
import { checkOwnerChatDelivery, type OwnerChatCheck } from "./signing.js";
import { COMPANIES_KEY, INBOUND_DELIVERY_PREFIX } from "./state.js";

/** The webhook endpoint that Hermes posts to. */
export const OWNER_CHAT_ENDPOINT = "owner-chat";

export type WebhookOutcome =
  | "ignored_endpoint"
  | "not_configured"
  | "bad_signature"
  | "missing_headers"
  | "stale"
  | "duplicate"
  | "invalid"
  | InboundOutcome;

/**
 * Outcomes that did nothing and that a retry cannot change. The host lets a
 * plugin answer only 200 (it returns) or 502 (it throws), and puts the
 * error message in the 502 body. So the worker throws `RefusedDelivery` for
 * these, and Hermes reads `owner-chat refused: <reason>` in the body as a
 * failure that it must not retry (contract v1.1).
 */
export const REFUSED_WEBHOOK_OUTCOMES: readonly WebhookOutcome[] = [
  "not_configured",
  "bad_signature",
  "missing_headers",
  "stale",
  "invalid",
  ...REFUSED_OUTCOMES,
];

/** The prefix of the error that marks a refused delivery in the host's 502 body. */
export const REFUSED_PREFIX = "owner-chat refused: ";

export class RefusedDelivery extends Error {
  constructor(readonly reason: WebhookOutcome) {
    super(`${REFUSED_PREFIX}${reason}`);
    this.name = "RefusedDelivery";
  }
}

/** Throw `RefusedDelivery` for an outcome in `REFUSED_WEBHOOK_OUTCOMES`; return the others. */
export function answerFor(outcome: WebhookOutcome): WebhookOutcome {
  if (REFUSED_WEBHOOK_OUTCOMES.includes(outcome)) throw new RefusedDelivery(outcome);
  return outcome;
}

/** What the webhook needs besides the host context. */
export interface WebhookEnv {
  secrets: SecretCache;
  /** Builds the outbound deps of a company, for `card_resolved` after an answer. */
  relayDeps: (companyId: string, config: MatrixConfig, now: number) => Promise<RelayDeps>;
}

function secretKey(companyId: string, config: MatrixConfig): string {
  const ref = config.inboundSecret;
  return `${companyId}:inbound:${ref.secretId}:${ref.version ?? "latest"}`;
}

interface Candidate {
  companyId: string;
  config: MatrixConfig;
  resolve: () => Promise<string>;
}

/**
 * Handle one delivery from Hermes and return what happened. The worker
 * passes the outcome to `answerFor`, which throws for a refused one. So:
 *
 * - a bad signature, checked against a fresh secret, returns
 *   `bad_signature`; nothing is done;
 * - a signature mismatch that cannot be checked against a fresh secret yet
 *   throws a plain error, so a real message signed with a rotated secret
 *   comes again;
 * - a stale timestamp returns `stale`; nothing is done;
 * - a failed write throws a plain error, and Hermes sends the message again.
 *
 * A webhook carries no Paperclip company: the company is the one whose
 * inbound secret signed the delivery.
 */
export async function handleOwnerChatWebhook(
  ctx: PluginContext,
  input: PluginWebhookInput,
  env: WebhookEnv,
  now = Date.now(),
): Promise<WebhookOutcome> {
  if (input.endpointKey !== OWNER_CHAT_ENDPOINT) return "ignored_endpoint";
  const companies = (((await ctx.state.get(COMPANIES_KEY)) as string[] | null) ?? []).slice().sort();
  const candidates: Candidate[] = [];
  for (const companyId of companies) {
    const parsed = parseConfig(await ctx.config.get(companyId));
    if ("problems" in parsed) continue;
    const config = parsed.config;
    const resolve = () => ctx.secrets.resolve(config.inboundSecret, { companyId, configPath: "inboundSecret" });
    candidates.push({ companyId, config, resolve });
  }
  if (candidates.length === 0) {
    ctx.logger.warn("An owner-chat delivery came, and no company has a valid matrix config");
    return "not_configured";
  }
  const match = await matchCompany(ctx, input, env.secrets, candidates, now);
  if (!match) {
    ctx.logger.warn("Refused an owner-chat delivery with a bad signature");
    return "bad_signature";
  }
  const { candidate, check } = match;
  if (!check.ok) {
    ctx.logger.warn("Refused an owner-chat delivery", { companyId: candidate.companyId, reason: check.reason });
    return check.reason;
  }
  const { companyId, config } = candidate;
  if (!(await recordDelivery(ctx.state, INBOUND_DELIVERY_PREFIX, check.deliveryId, now))) return "duplicate";
  const parsed = parseInbound(input.parsedBody ?? safeParse(input.rawBody));
  if ("problem" in parsed) {
    ctx.logger.warn("Dropped an owner-chat message that is not valid", { companyId, deliveryId: check.deliveryId, problem: parsed.problem });
    return "invalid";
  }
  try {
    const outcome = await handleInbound(await env.relayDeps(companyId, config, now), parsed.message);
    ctx.logger.info("Handled an owner-chat message", { companyId, deliveryId: check.deliveryId, type: parsed.message.type, outcome });
    return outcome;
  } catch (error) {
    // Give the delivery id back, so the retry of Hermes is not a duplicate.
    await ctx.state.delete(instanceKey(`${INBOUND_DELIVERY_PREFIX}:${check.deliveryId}`));
    ctx.logger.error("Failed to handle an owner-chat message; Hermes sends it again", {
      companyId,
      deliveryId: check.deliveryId,
      error: String(error),
    });
    throw error;
  }
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * The company whose inbound secret signed the delivery. The cached secrets
 * are tried first; on no match, each secret is resolved again, in case it was
 * rotated behind the same ref. When a secret was resolved too recently to
 * try again, the delivery could still be real, so this throws (502) and
 * Hermes sends it again later. Forged traffic then resolves nothing.
 */
async function matchCompany(
  ctx: PluginContext,
  input: PluginWebhookInput,
  secrets: SecretCache,
  candidates: Candidate[],
  now: number,
): Promise<{ candidate: Candidate; check: OwnerChatCheck } | null> {
  for (const candidate of candidates) {
    const check = checkOwnerChatDelivery(input, await secrets.get(secretKey(candidate.companyId, candidate.config), candidate.resolve), now);
    if (check.ok || check.reason === "stale") return { candidate, check };
    if (check.reason === "missing_headers") return { candidate, check };
  }
  let unchecked = false;
  for (const candidate of candidates) {
    let fresh: string | undefined;
    try {
      fresh = await secrets.refresh(secretKey(candidate.companyId, candidate.config), candidate.resolve);
    } catch (error) {
      ctx.logger.warn("Could not resolve the inbound secret again", { companyId: candidate.companyId, error: String(error) });
    }
    if (fresh === undefined) {
      unchecked = true;
      continue;
    }
    const check = checkOwnerChatDelivery(input, fresh, now);
    if (check.ok || check.reason === "stale") return { candidate, check };
  }
  if (unchecked) throw new Error("Owner-chat signature mismatch; the inbound secret cannot be checked again yet");
  return null;
}
