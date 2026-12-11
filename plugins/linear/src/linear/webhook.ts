import {
  checkSignedDelivery,
  recordDelivery,
  type DeliveryCheck,
  type DeliveryStore,
  type SignedDeliveryFormat,
} from "@ryanjdillon/paperclip-shared";

export { header, signatureMatches, type DeliveryCheck, type DeliveryStore } from "@ryanjdillon/paperclip-shared";

/** Linear rejects nothing older than this; neither do we accept it. */
export const MAX_DELIVERY_AGE_MS = 60_000;

/**
 * Linear signs the raw body with HMAC-SHA256, sends it hex-encoded in
 * `Linear-Signature`, and puts the send time in `webhookTimestamp`.
 */
const LINEAR_DELIVERY: SignedDeliveryFormat = {
  deliveryHeader: "linear-delivery",
  signatureHeader: "linear-signature",
  timestampField: "webhookTimestamp",
  maxAgeMs: MAX_DELIVERY_AGE_MS,
};

/**
 * Check one delivery before anything acts on it: it has a delivery id, its
 * signature matches, and its `webhookTimestamp` is within a minute of now.
 */
export function checkDelivery(
  input: { headers: Record<string, string | string[]>; rawBody: string },
  secret: string,
  now: number,
): DeliveryCheck {
  return checkSignedDelivery(input, secret, now, LINEAR_DELIVERY);
}

/**
 * Record a delivery id; returns false when it was already recorded, so a
 * retried delivery is handled once. Linear retries the same id after a failure.
 */
export function firstDelivery(store: DeliveryStore, deliveryId: string, now: number): Promise<boolean> {
  return recordDelivery(store, "linear-delivery", deliveryId, now);
}
