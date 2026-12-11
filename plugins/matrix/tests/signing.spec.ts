import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkOwnerChatDelivery, MAX_AGE_MS, signOwnerChat } from "../src/signing.js";

const secret = "s3cret";
const now = 1_765_400_000_000;
const rawBody = JSON.stringify({ type: "owner_message", lead: "cos", matrixEventId: "$e1", text: "hi" });

function signed(opts: { secret?: string; ts?: number; id?: string | null; prefix?: string; body?: string } = {}) {
  const timestamp = String(Math.floor((opts.ts ?? now) / 1000));
  const body = opts.body ?? rawBody;
  const hex = createHmac("sha256", opts.secret ?? secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const headers: Record<string, string> = {
    "X-Owner-Chat-Timestamp": timestamp,
    "X-Owner-Chat-Signature": `${opts.prefix ?? "sha256="}${hex}`,
  };
  if (opts.id !== null) headers["X-Owner-Chat-Delivery"] = opts.id ?? "d-1";
  return { headers, rawBody: body };
}

describe("checkOwnerChatDelivery", () => {
  it("accepts a signed, fresh delivery with title-case headers", () => {
    expect(checkOwnerChatDelivery(signed(), secret, now)).toEqual({ ok: true, deliveryId: "d-1" });
  });

  it("rejects another secret, a changed body, and a signature without its prefix", () => {
    expect(checkOwnerChatDelivery(signed({ secret: "other" }), secret, now)).toEqual({ ok: false, reason: "bad_signature" });
    expect(checkOwnerChatDelivery(signed({ body: rawBody.replace("hi", "ho") }), secret, now)).toEqual({ ok: false, reason: "bad_signature" });
    expect(checkOwnerChatDelivery(signed({ prefix: "" }), secret, now)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("signs the timestamp: a new timestamp on an old signature does not pass", () => {
    const old = signed();
    const moved = { ...old, headers: { ...old.headers, "X-Owner-Chat-Timestamp": String(Math.floor(now / 1000) + 5) } };
    expect(checkOwnerChatDelivery(moved, secret, now)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a delivery more than 60 s old or ahead, and keeps one at the edge", () => {
    expect(checkOwnerChatDelivery(signed({ ts: now - MAX_AGE_MS - 1000 }), secret, now)).toEqual({ ok: false, reason: "stale" });
    expect(checkOwnerChatDelivery(signed({ ts: now + MAX_AGE_MS + 1000 }), secret, now)).toEqual({ ok: false, reason: "stale" });
    expect(checkOwnerChatDelivery(signed({ ts: now - MAX_AGE_MS }), secret, now).ok).toBe(true);
  });

  it("needs the delivery id", () => {
    expect(checkOwnerChatDelivery(signed({ id: null }), secret, now)).toEqual({ ok: false, reason: "missing_headers" });
  });
});

describe("signOwnerChat", () => {
  it("makes headers that the check accepts", () => {
    const headers = signOwnerChat(rawBody, secret, "d-9", now);
    expect(headers["x-owner-chat-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(checkOwnerChatDelivery({ headers, rawBody }, secret, now)).toEqual({ ok: true, deliveryId: "d-9" });
  });
});
