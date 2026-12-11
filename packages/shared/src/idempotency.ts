import { createHash } from "node:crypto";
import { instanceKey } from "./state.js";

/**
 * Outbound write keys, recorded before the call so a repeat never writes
 * twice. `namespace` names the plugin's remote system, for example `linear`.
 */
export function outboundKey<const N extends string>(namespace: N, key: string) {
  return instanceKey(`${namespace}-outbound:${key}` as `${N}-outbound:${string}`);
}

/**
 * A UUID v4 made from `parts`, the same on every call. Two workers that
 * create one remote object send the same id, so the remote system makes one
 * object. The version and variant bits are set, so a system that accepts a
 * caller's UUID v4 accepts it. Live records hold ids made from their parts,
 * so a caller must never change the parts it passes.
 */
export function stableUuid(...parts: string[]): string {
  const bytes = createHash("sha256").update(parts.join(":")).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A short FNV-1a hash of a text, in hex, for idempotency keys made from content. */
export function contentHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}
