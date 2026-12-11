import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instanceKey, MIN_REFRESH_INTERVAL_MS, SecretCache } from "@ryanjdillon/paperclip-shared";
import { handleOwnerChatWebhook } from "../src/webhook.js";
import plugin from "../src/worker.js";
import { chatIssueId, delivery, fakeHermes, now, ownerUserId, setupHarness, webhookEnv } from "./fakes.js";

const message = { type: "owner_message", lead: "cos", matrixEventId: "$event-1", text: "What is the status of the POC?" };

describe("owner-chat webhook", () => {
  let harness: Awaited<ReturnType<typeof setupHarness>>;
  let hermes: ReturnType<typeof fakeHermes>;
  let env: ReturnType<typeof webhookEnv>;

  beforeEach(async () => {
    harness = await setupHarness();
    hermes = fakeHermes();
    env = webhookEnv(harness, hermes.fetch);
  });

  it("puts the owner's text on the lead's chat issue as the owner's comment", async () => {
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message), env, now)).toBe("relayed");
    const comments = await harness.ctx.issues.listComments(chatIssueId, "company-1");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ body: message.text, authorUserId: ownerUserId, authorType: "user" });
    // The plugin knows the comment as its own, for the loop guard.
    expect(harness.getState(instanceKey(`matrix-own-comment:${comments[0].id}`))).not.toBeNull();
  });

  it("drops a second delivery with the same delivery id", async () => {
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message), env, now)).toBe("relayed");
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message), env, now)).toBe("duplicate");
    expect(await harness.ctx.issues.listComments(chatIssueId, "company-1")).toHaveLength(1);
  });

  it("acts once for a Matrix event id, also under a new delivery id", async () => {
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message, { id: "d-1" }), env, now)).toBe("relayed");
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message, { id: "d-2" }), env, now)).toBe("duplicate_event");
    expect(await harness.ctx.issues.listComments(chatIssueId, "company-1")).toHaveLength(1);
  });

  it("drops a stale delivery and does nothing", async () => {
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message, { timestampMs: now - 61_000 }), env, now)).toBe("stale");
    expect(await harness.ctx.issues.listComments(chatIssueId, "company-1")).toHaveLength(0);
  });

  it("drops an unknown lead and a message that is not valid", async () => {
    expect(await handleOwnerChatWebhook(harness.ctx, delivery({ ...message, lead: "nobody" }), env, now)).toBe("unknown_lead");
    expect(await handleOwnerChatWebhook(harness.ctx, delivery({ type: "owner_message", lead: "cos" }, { id: "d-2" }), env, now)).toBe("invalid");
    expect(await harness.ctx.issues.listComments(chatIssueId, "company-1")).toHaveLength(0);
  });

  it("throws a refusal for the host's 502 body when a delivery is refused, and returns otherwise", async () => {
    const onWebhook = plugin.definition.onWebhook!;
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      await expect(onWebhook(delivery(message, { id: "d-6", timestampMs: Date.now() }))).resolves.toBeUndefined();
      await expect(onWebhook(delivery(message, { id: "d-8", timestampMs: Date.now() - 120_000 }))).rejects.toThrow(
        /^owner-chat refused: stale$/,
      );
      await expect(onWebhook(delivery({ ...message, lead: "nobody" }, { id: "d-7", timestampMs: Date.now() }))).rejects.toThrow(
        "owner-chat refused: unknown_lead",
      );
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      await expect(onWebhook(delivery(message, { secret: "forged", id: "d-9", timestampMs: Date.now() }))).rejects.toThrow(
        /^owner-chat refused: bad_signature$/,
      );
    } finally {
      vi.useRealTimers();
    }
    expect(await harness.ctx.issues.listComments(chatIssueId, "company-1")).toHaveLength(1);
  });

  it("ignores other endpoints", async () => {
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message, { endpointKey: "other" }), env, now)).toBe("ignored_endpoint");
  });

  it("gives back the delivery id and the event claim when the write fails, so the retry acts", async () => {
    const create = harness.ctx.issues.createComment;
    harness.ctx.issues.createComment = async () => {
      throw new Error("database is down");
    };
    await expect(handleOwnerChatWebhook(harness.ctx, delivery(message), env, now)).rejects.toThrow("database is down");
    expect(harness.getState(instanceKey("matrix-delivery:d-1"))).toBeUndefined();
    expect(harness.getState(instanceKey("matrix-event:$event-1"))).toBeUndefined();
    harness.ctx.issues.createComment = create;
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(message), env, now)).toBe("relayed");
  });

  describe("signature", () => {
    let resolves: number;
    let current: string;
    let cache: SecretCache;

    beforeEach(() => {
      resolves = 0;
      current = "inbound-1";
      harness.ctx.secrets.resolve = async () => {
        resolves++;
        return current;
      };
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      cache = new SecretCache();
      env = webhookEnv(harness, hermes.fetch, cache);
    });

    afterEach(() => vi.useRealTimers());

    it("rejects a forged signature once it has checked a fresh secret, and acts on nothing", async () => {
      expect(await handleOwnerChatWebhook(harness.ctx, delivery(message, { secret: "inbound-1", id: "d-0" }), env, now)).toBe("relayed");
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      const forged = delivery({ ...message, matrixEventId: "$event-2" }, { secret: "forged", id: "d-1" });
      expect(await handleOwnerChatWebhook(harness.ctx, forged, env, now)).toBe("bad_signature");
      expect(harness.getState(instanceKey("matrix-delivery:d-1"))).toBeUndefined();
      expect(await harness.ctx.issues.listComments(chatIssueId, "company-1")).toHaveLength(1);
    });

    it("answers 5xx without a resolve when the secret was checked too recently, then accepts a rotated secret", async () => {
      expect(await handleOwnerChatWebhook(harness.ctx, delivery(message, { secret: "inbound-1", id: "d-0" }), env, now)).toBe("relayed");
      current = "inbound-2";
      const rotated = delivery({ ...message, matrixEventId: "$event-2" }, { secret: "inbound-2", id: "d-1" });
      await expect(handleOwnerChatWebhook(harness.ctx, rotated, env, now)).rejects.toThrow("signature mismatch");
      for (let i = 0; i < 10; i++) {
        await expect(handleOwnerChatWebhook(harness.ctx, delivery(message, { secret: "forged", id: `f-${i}` }), env, now)).rejects.toThrow();
      }
      expect(resolves).toBe(1);
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      expect(await handleOwnerChatWebhook(harness.ctx, rotated, env, now)).toBe("relayed");
      expect(resolves).toBe(2);
    });
  });
});
