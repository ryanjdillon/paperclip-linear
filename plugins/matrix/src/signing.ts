import { createHmac } from "node:crypto";
import { header, signatureMatches } from "@ryanjdillon/paperclip-shared";

/**
 * The owner-chat signature (contract v1, DIL-1150). Both directions use it,
 * each with its own secret:
 *
 * - `X-Owner-Chat-Timestamp`: the send time in unix seconds;
 * - `X-Owner-Chat-Delivery`: a UUID, the same on each retry of one message;
 * - `X-Owner-Chat-Signature`: `sha256=<hex>`, the HMAC-SHA256 of
 *   `<timestamp>.<raw body>`.
 *
 * The timestamp is in a header, not in the body, and is part of the signed
 * text. So the shared `checkSignedDelivery` does not fit; this module uses
 * the shared HMAC compare on the signed text.
 */

export const TIMESTAMP_HEADER = "x-owner-chat-timestamp";
export const DELIVERY_HEADER = "x-owner-chat-delivery";
export const SIGNATURE_HEADER = "x-owner-chat-signature";

/** The largest difference between the send time and now. */
export const MAX_AGE_MS = 60_000;

export type OwnerChatCheck =
  | { ok: true; deliveryId: string }
  | { ok: false; reason: "missing_headers" | "bad_signature" | "stale" };

const UNIX_SECONDS = /^\d{1,12}$/;

/**
 * Check one delivery before anything acts on it: it has the three headers,
 * the signature matches, and the timestamp is within `MAX_AGE_MS` of now.
 * The signature is checked before the time, so an unsigned caller cannot
 * learn anything from the answer.
 */
export function checkOwnerChatDelivery(
  input: { headers: Record<string, string | string[]>; rawBody: string },
  secret: string,
  nowMs: number,
): OwnerChatCheck {
  const timestamp = header(input.headers, TIMESTAMP_HEADER);
  const deliveryId = header(input.headers, DELIVERY_HEADER);
  const signature = header(input.headers, SIGNATURE_HEADER);
  if (!timestamp || !deliveryId || !signature) return { ok: false, reason: "missing_headers" };
  if (!signature.startsWith("sha256=") || !UNIX_SECONDS.test(timestamp)) return { ok: false, reason: "bad_signature" };
  if (!signatureMatches(`${timestamp}.${input.rawBody}`, signature.slice("sha256=".length), secret)) {
    return { ok: false, reason: "bad_signature" };
  }
  if (Math.abs(nowMs - Number(timestamp) * 1000) > MAX_AGE_MS) return { ok: false, reason: "stale" };
  return { ok: true, deliveryId };
}

/** The headers for one signed send. Each retry signs again with a new time. */
export function signOwnerChat(rawBody: string, secret: string, deliveryId: string, nowMs: number): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const hex = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  return {
    "content-type": "application/json",
    [TIMESTAMP_HEADER]: timestamp,
    [DELIVERY_HEADER]: deliveryId,
    [SIGNATURE_HEADER]: `sha256=${hex}`,
  };
}
