import { createHmac, timingSafeEqual } from "node:crypto";
import { instanceKey, recordOnce, type InstanceStateStore } from "./state.js";

/**
 * Checks for signed webhook deliveries: an HMAC-SHA256 signature of the raw
 * body, a timestamp in the body that must be recent, and a delivery id that
 * is handled once. A plugin gives the header names and the timestamp field of
 * its remote system.
 */

export type DeliveryCheck =
  | { ok: true; deliveryId: string }
  | { ok: false; reason: "missing_delivery_id" | "bad_signature" | "stale" | "bad_body" };

/** How one remote system signs and dates its deliveries. */
export interface SignedDeliveryFormat {
  /** The header with the delivery id. */
  deliveryHeader: string;
  /** The header with the hex-encoded HMAC-SHA256 of the raw body. */
  signatureHeader: string;
  /** The body field with the send time in ms. */
  timestampField: string;
  /** The largest difference between the send time and now, in ms. */
  maxAgeMs: number;
}

/** Read a header case-insensitively; repeated headers take the first value. */
export function header(headers: Record<string, string | string[]>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

/** True when `signature` is the hex-encoded HMAC-SHA256 of the raw body with `secret`. */
export function signatureMatches(rawBody: string, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^[0-9a-f]+$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Check one delivery before anything acts on it: it has a delivery id, its
 * signature matches, and its timestamp is within `maxAgeMs` of now.
 */
export function checkSignedDelivery(
  input: { headers: Record<string, string | string[]>; rawBody: string },
  secret: string,
  now: number,
  format: SignedDeliveryFormat,
): DeliveryCheck {
  const deliveryId = header(input.headers, format.deliveryHeader);
  if (!deliveryId) return { ok: false, reason: "missing_delivery_id" };
  if (!signatureMatches(input.rawBody, header(input.headers, format.signatureHeader), secret)) {
    return { ok: false, reason: "bad_signature" };
  }
  let timestamp: unknown;
  try {
    timestamp = (JSON.parse(input.rawBody) as Record<string, unknown>)[format.timestampField];
  } catch {
    return { ok: false, reason: "bad_body" };
  }
  if (typeof timestamp !== "number" || Math.abs(now - timestamp) > format.maxAgeMs) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, deliveryId };
}

/** The plugin-state operations delivery dedupe needs. */
export type DeliveryStore = InstanceStateStore;

/**
 * Record a delivery id under `prefix`; returns false when it was already
 * recorded, so a retried delivery is handled once.
 */
export async function recordDelivery(store: DeliveryStore, prefix: string, deliveryId: string, now: number): Promise<boolean> {
  return recordOnce(store, instanceKey(`${prefix}:${deliveryId}`), now);
}
