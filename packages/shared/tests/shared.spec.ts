import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkSignedDelivery,
  contentHash,
  instanceKey,
  outboundKey,
  recordDelivery,
  recordOnce,
  stableUuid,
  type InstanceStateKey,
} from "../src/index.js";

function memoryStore() {
  const values = new Map<string, unknown>();
  return {
    values,
    get: async (key: InstanceStateKey) => values.get(key.stateKey) ?? null,
    set: async (key: InstanceStateKey, value: unknown) => void values.set(key.stateKey, value),
  };
}

describe("checkSignedDelivery", () => {
  const format = { deliveryHeader: "x-id", signatureHeader: "x-sig", timestampField: "sentAt", maxAgeMs: 1000 };
  const secret = "s3cret";
  const now = 1_000_000;
  const body = JSON.stringify({ sentAt: now });
  const sig = createHmac("sha256", secret).update(body).digest("hex");

  it("takes the header names and the timestamp field from the format", () => {
    expect(checkSignedDelivery({ headers: { "X-Id": "d-1", "X-Sig": sig }, rawBody: body }, secret, now, format)).toEqual({
      ok: true,
      deliveryId: "d-1",
    });
  });

  it("refuses a delivery older than maxAgeMs", () => {
    expect(checkSignedDelivery({ headers: { "x-id": "d-1", "x-sig": sig }, rawBody: body }, secret, now + 1001, format)).toEqual({
      ok: false,
      reason: "stale",
    });
  });
});

describe("plugin state", () => {
  it("records a key once", async () => {
    const store = memoryStore();
    expect(await recordOnce(store, instanceKey("k"), 1)).toBe(true);
    expect(await recordOnce(store, instanceKey("k"), 2)).toBe(false);
    expect(store.values.get("k")).toBe(1);
  });

  it("records a key once when two calls run at the same time", async () => {
    const values = new Map<string, unknown>();
    // The read answers after a delay with the value it saw first, as a host
    // round trip does, so both calls read before either writes.
    const store = {
      get: async (key: InstanceStateKey) => {
        const value = values.get(key.stateKey) ?? null;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return value;
      },
      set: async (key: InstanceStateKey, value: unknown) => void values.set(key.stateKey, value),
    };
    const results = await Promise.all([recordOnce(store, instanceKey("k"), 1), recordOnce(store, instanceKey("k"), 2)]);
    expect(results).toEqual([true, false]);
    expect(values.get("k")).toBe(1);
    expect(await recordOnce(store, instanceKey("k"), 3)).toBe(false);
  });

  it("frees the claim after a failed write, so a later call can record", async () => {
    const values = new Map<string, unknown>();
    let fail = true;
    const store = {
      get: async (key: InstanceStateKey) => values.get(key.stateKey) ?? null,
      set: async (key: InstanceStateKey, value: unknown) => {
        if (fail) throw new Error("host down");
        values.set(key.stateKey, value);
      },
    };
    await expect(recordOnce(store, instanceKey("k"), 1)).rejects.toThrow("host down");
    fail = false;
    expect(await recordOnce(store, instanceKey("k"), 2)).toBe(true);
  });

  it("records a delivery id under its prefix once", async () => {
    const store = memoryStore();
    expect(await recordDelivery(store, "matrix-txn", "t-1", 5)).toBe(true);
    expect(await recordDelivery(store, "matrix-txn", "t-1", 6)).toBe(false);
    expect([...store.values.keys()]).toEqual(["matrix-txn:t-1"]);
  });
});

describe("idempotency", () => {
  it("names outbound keys by namespace", () => {
    expect(outboundKey("matrix", "event:1")).toEqual({ scopeKind: "instance", stateKey: "matrix-outbound:event:1" });
  });

  it("makes the same UUID v4 from the same parts", () => {
    const id = stableUuid("seed", "company", "issue");
    expect(id).toBe(stableUuid("seed", "company", "issue"));
    expect(id).not.toBe(stableUuid("seed", "company", "other"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("hashes content to short hex", () => {
    expect(contentHash("")).toBe("811c9dc5");
    expect(contentHash("abc")).toBe(contentHash("abc"));
  });
});
