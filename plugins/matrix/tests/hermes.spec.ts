import { describe, expect, it } from "vitest";
import { instanceKey } from "@ryanjdillon/paperclip-shared";
import { HermesClient } from "../src/hermes.js";
import { deliveryIdFor, handleCommentEvent } from "../src/relay.js";
import { checkOwnerChatDelivery } from "../src/signing.js";
import { chatIssueId, comment, companyId, cosAgentId, fakeHermes, now, relayDeps, setupHarness } from "./fakes.js";

const message = { type: "card_resolved", issueId: "i-1", interactionId: "c-1", answer: "Yes" } as const;

function client(responses: Array<number | Error>) {
  const hermes = fakeHermes(responses);
  const waits: number[] = [];
  let clock = now;
  const c = new HermesClient(hermes.fetch, "https://hermes.example/webhooks/paperclip", async () => "out-secret", {
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });
  return { c, hermes, waits };
}

describe("HermesClient", () => {
  it("retries a 5xx and a network error with backoff, under one delivery id, signed again each time", async () => {
    const { c, hermes, waits } = client([503, new Error("ECONNRESET"), 200]);
    expect(await c.send("d-1", message)).toMatchObject({ result: "sent", status: 200 });
    expect(waits).toEqual([1_000, 4_000]);
    expect(hermes.requests.map((r) => r.headers["x-owner-chat-delivery"])).toEqual(["d-1", "d-1", "d-1"]);
    const timestamps = hermes.requests.map((r) => r.headers["x-owner-chat-timestamp"]);
    expect(new Set(timestamps).size).toBe(3);
    const last = hermes.requests[2];
    expect(checkOwnerChatDelivery({ headers: last.headers, rawBody: last.rawBody }, "out-secret", now + 5_000).ok).toBe(true);
  });

  it("does not retry a 401", async () => {
    const { c, hermes } = client([401]);
    expect(await c.send("d-1", message)).toMatchObject({ result: "rejected", status: 401 });
    expect(hermes.requests).toHaveLength(1);
  });

  it("gives up after the last retry", async () => {
    const { c, hermes } = client([500, 502, 503]);
    expect(await c.send("d-1", message)).toMatchObject({ result: "failed", status: 503 });
    expect(hermes.requests).toHaveLength(3);
  });
});

describe("sent-state", () => {
  it("records nothing for a failed send, so the next event sends with the same delivery id", async () => {
    const harness = await setupHarness({ issueComments: [comment("c-1", chatIssueId)] });
    const failing = fakeHermes([500, 500, 500]);
    const event = {
      eventId: "e-1",
      eventType: "issue.comment.created" as const,
      occurredAt: new Date(now).toISOString(),
      companyId,
      entityId: chatIssueId,
      actorType: "agent" as const,
      actorId: cosAgentId,
      payload: { commentId: "c-1" },
    };
    expect(await handleCommentEvent(relayDeps(harness, failing.fetch), event)).toBe("failed");
    expect(harness.getState(instanceKey("hermes-outbound:comment:c-1"))).toBeUndefined();
    expect(harness.logs.some((l) => l.level === "warn" && l.message.includes("reconcile job"))).toBe(true);

    const ok = fakeHermes();
    expect(await handleCommentEvent(relayDeps(harness, ok.fetch), event)).toBe("sent");
    const id = deliveryIdFor(companyId, "comment:c-1");
    expect(failing.requests[0].headers["x-owner-chat-delivery"]).toBe(id);
    expect(ok.requests[0].headers["x-owner-chat-delivery"]).toBe(id);
    expect(harness.getState(instanceKey("hermes-outbound:comment:c-1"))).toMatchObject({ deliveryId: id });
  });

  it("logs an error and records nothing when Hermes refuses the signature", async () => {
    const harness = await setupHarness({ issueComments: [comment("c-1", chatIssueId)] });
    const refusing = fakeHermes([401]);
    const event = {
      eventId: "e-1",
      eventType: "issue.comment.created" as const,
      occurredAt: new Date(now).toISOString(),
      companyId,
      entityId: chatIssueId,
      actorType: "agent" as const,
      actorId: cosAgentId,
      payload: { commentId: "c-1" },
    };
    expect(await handleCommentEvent(relayDeps(harness, refusing.fetch), event)).toBe("rejected");
    expect(refusing.requests).toHaveLength(1);
    expect(harness.logs.some((l) => l.level === "error" && l.message.includes("refused"))).toBe(true);
    expect(harness.getState(instanceKey("hermes-outbound:comment:c-1"))).toBeUndefined();
  });
});
