import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import { COMPANIES_KEY } from "../src/reconcile.js";
import { MIN_REFRESH_INTERVAL_MS } from "@ryanjdillon/paperclip-shared";
import plugin, { eventHandlers, handleLinearWebhook, organizationKey, webhookSecrets } from "../src/worker.js";

const companyId = "company-1";
const orgId = "linear-org-1";
const secretRef = { type: "secret_ref", secretId: "secret-1" } as const;
const config = {
  linearOrganizationId: orgId,
  webhookSecret: secretRef,
  linearClientId: "client-1",
  linearClientSecret: { type: "secret_ref", secretId: "secret-2" },
  mode: "observe",
  routing: { leads: { delivery: { paperclipProjectId: "p1", agentId: "a1" } }, projects: { "lin-p1": "delivery" } },
};
const now = 1_762_000_000_000;
/** An agent session event the plugin acts on. */
const session = { type: "AgentSessionEvent", action: "created" };

/** The test harness resolves a secret ref to `resolved:<ref>`. */
const harnessSecret = `resolved:${String(secretRef)}`;

function delivery(body: Record<string, unknown>, id = "d-1", secret = harnessSecret) {
  const rawBody = JSON.stringify(body);
  return {
    endpointKey: "linear",
    headers: {
      "linear-delivery": id,
      "linear-signature": createHmac("sha256", secret).update(rawBody).digest("hex"),
    },
    rawBody,
    parsedBody: body,
    requestId: "req-1",
  };
}

describe("manifest", () => {
  it("declares the Linear webhook and the capabilities it needs", () => {
    expect(manifest.webhooks?.map((w) => w.endpointKey)).toEqual(["linear"]);
    expect(manifest.jobs?.map((j) => [j.jobKey, j.schedule])).toEqual([["reconcile", "*/5 * * * *"]]);
    for (const capability of ["webhooks.receive", "secrets.read-ref", "plugin.state.read", "plugin.state.write", "jobs.schedule"]) {
      expect(manifest.capabilities).toContain(capability);
    }
  });
});

describe("Linear webhook handling", () => {
  let harness: ReturnType<typeof createTestHarness>;

  beforeEach(async () => {
    webhookSecrets.clear();
    harness = createTestHarness({ manifest, config });
    await plugin.definition.setup(harness.ctx);
    await plugin.definition.onConfigChanged?.(config, { companyId });
  });

  it("maps the configured Linear workspace to its company and registers the company for reconcile", () => {
    expect(harness.getState(organizationKey(orgId))).toBe(companyId);
    expect(harness.getState(COMPANIES_KEY)).toEqual([companyId]);
  });

  it("accepts a signed delivery once and drops the retry", async () => {
    const body = { organizationId: orgId, ...session, webhookTimestamp: now };
    expect(await handleLinearWebhook(harness.ctx, delivery(body), now)).toBe("accepted");
    expect(await handleLinearWebhook(harness.ctx, delivery(body), now)).toBe("duplicate");
  });

  it("rejects a forged signature once it has checked a fresh secret", async () => {
    const body = { organizationId: orgId, ...session, webhookTimestamp: now };
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      await handleLinearWebhook(harness.ctx, delivery(body, "d-1"), now);
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "d-2", "wrong"), now)).toBe("rejected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores deliveries for a workspace no company is configured for", async () => {
    const body = { organizationId: "someone-else", ...session, webhookTimestamp: now };
    expect(await handleLinearWebhook(harness.ctx, delivery(body), now)).toBe("unknown_organization");
  });

  it("accepts a comment creation and ignores it when its issue has no link", async () => {
    const body = { organizationId: orgId, type: "Comment", action: "create", data: { id: "c-1", issueId: "lin-x" }, webhookTimestamp: now };
    expect(await handleLinearWebhook(harness.ctx, delivery(body), now)).toBe("accepted");
    expect(harness.logs.some((l) => l.message === "Handled a Linear comment" && l.meta?.outcome === "unlinked")).toBe(true);
    expect(await handleLinearWebhook(harness.ctx, delivery(body), now)).toBe("duplicate");
  });

  it("ignores an issue state change without a delivery record when the owner queue is off", async () => {
    const body = { organizationId: orgId, type: "Issue", action: "update", data: { id: "lin-x" }, updatedFrom: { stateId: "st-1" }, webhookTimestamp: now };
    expect(await handleLinearWebhook(harness.ctx, delivery(body, "d-issue"), now)).toBe("ignored_type");
    expect(harness.getState({ scopeKind: "instance", stateKey: "linear-delivery:d-issue" })).toBeUndefined();
  });

  it("accepts an issue state change and ignores it when the issue is not an owner item", async () => {
    harness.setConfig({ ...config, ownerQueue: { teamId: "t", assigneeLinearUserId: "u", paperclipUserId: "p" } });
    const body = { organizationId: orgId, type: "Issue", action: "update", data: { id: "lin-x" }, updatedFrom: { stateId: "st-1" }, webhookTimestamp: now };
    expect(await handleLinearWebhook(harness.ctx, delivery(body), now)).toBe("accepted");
    expect(harness.logs.some((l) => l.message === "Handled a Linear issue state change" && l.meta?.outcome === "unlinked")).toBe(true);
  });

  it("ignores issue deliveries and comment changes without resolving the secret", async () => {
    let resolves = 0;
    const resolve = harness.ctx.secrets.resolve;
    harness.ctx.secrets.resolve = async (...args) => {
      resolves++;
      return resolve(...args);
    };
    const bodies = [
      { type: "Issue", action: "remove" },
      { type: "Issue", action: "update" },
      { type: "Issue", action: "update", updatedFrom: { title: "Old title" } },
      { type: "Issue", action: "create", updatedFrom: { stateId: "st-1" } },
      { type: "Comment", action: "update" },
      { type: "Comment", action: "remove" },
      { type: "AgentSessionEvent", action: "unknown" },
      { action: "created" },
    ];
    for (const [i, body] of bodies.entries()) {
      const d = delivery({ organizationId: orgId, ...body, webhookTimestamp: now }, `d-${i}`);
      expect(await handleLinearWebhook(harness.ctx, d, now)).toBe("ignored_type");
      expect(harness.getState({ scopeKind: "instance", stateKey: `linear-delivery:d-${i}` })).toBeUndefined();
    }
    expect(resolves).toBe(0);
  });

  it("resolves the signing secret once for a burst of agent session deliveries", async () => {
    let resolves = 0;
    const resolve = harness.ctx.secrets.resolve;
    harness.ctx.secrets.resolve = async (...args) => {
      resolves++;
      return resolve(...args);
    };
    const prompted = { organizationId: orgId, type: "AgentSessionEvent", action: "prompted", webhookTimestamp: now };
    const outcomes = await Promise.all(
      Array.from({ length: 40 }, (_, i) => handleLinearWebhook(harness.ctx, delivery(prompted, `burst-${i}`), now)),
    );
    expect(new Set(outcomes)).toEqual(new Set(["accepted"]));
    expect(resolves).toBe(1);
  });

  describe("with a secret that changes", () => {
    let current: string;
    let resolves: number;
    let fail: boolean;
    const body = { organizationId: orgId, ...session, webhookTimestamp: now };

    beforeEach(() => {
      current = "old-secret";
      resolves = 0;
      fail = false;
      harness.ctx.secrets.resolve = async () => {
        resolves++;
        if (fail) throw new Error("Rate limit exceeded for secret resolution");
        return current;
      };
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    });

    afterEach(() => vi.useRealTimers());

    it("accepts a delivery signed with a rotated secret", async () => {
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "r-1", "old-secret"), now)).toBe("accepted");
      current = "new-secret";
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      // The cache still holds the old value; the mismatch forces one re-resolve.
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "r-2", "new-secret"), now)).toBe("accepted");
      expect(resolves).toBe(2);
    });

    it("answers 502 without a resolve when the secret was checked too recently", async () => {
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "r-1", "old-secret"), now)).toBe("accepted");
      current = "new-secret";
      // A real delivery signed with the rotated secret: Linear must send it again.
      await expect(handleLinearWebhook(harness.ctx, delivery(body, "r-2", "new-secret"), now)).rejects.toThrow(
        "signature mismatch",
      );
      expect(harness.getState({ scopeKind: "instance", stateKey: "linear-delivery:r-2" })).toBeUndefined();
      for (let i = 0; i < 20; i++) {
        await expect(handleLinearWebhook(harness.ctx, delivery(body, `f-${i}`, "forged"), now)).rejects.toThrow();
      }
      expect(resolves).toBe(1);
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "r-2", "new-secret"), now)).toBe("accepted");
      expect(resolves).toBe(2);
    });

    it("keeps the cached secret and limits resolves after a failed refresh", async () => {
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "r-1", "old-secret"), now)).toBe("accepted");
      vi.setSystemTime(Date.now() + MIN_REFRESH_INTERVAL_MS);
      fail = true;
      for (let i = 0; i < 20; i++) {
        await expect(handleLinearWebhook(harness.ctx, delivery(body, `f-${i}`, "forged"), now)).rejects.toThrow(
          "signature mismatch",
        );
      }
      expect(resolves).toBe(2);
      // The good secret is still cached, so real deliveries need no resolve.
      expect(await handleLinearWebhook(harness.ctx, delivery(body, "r-2", "old-secret"), now)).toBe("accepted");
      expect(resolves).toBe(2);
    });
  });

  it("ignores other endpoints", async () => {
    expect(await handleLinearWebhook(harness.ctx, { ...delivery({}), endpointKey: "other" }, now)).toBe("ignored_endpoint");
  });
});

describe("event subscriptions", () => {
  // The host sends an event once for each `events.on` call of its type, and
  // the SDK runs every handler of the type for each send (DIL-1181).
  it("subscribes once to each Paperclip event type", async () => {
    const harness = createTestHarness({ manifest, config });
    const on = vi.spyOn(harness.ctx.events, "on");
    await plugin.definition.setup(harness.ctx);
    const types = on.mock.calls.map(([eventType]) => eventType);
    expect(types).toHaveLength(new Set(types).size);
    expect(new Set(types)).toEqual(new Set(eventHandlers().keys()));
  });

  it("runs the status report and the mirror for one comment event, in that order", () => {
    const names = (eventHandlers().get("issue.comment.created") ?? []).map((handler) => handler.name);
    expect(names).toEqual(["handleStatusPaperclipEvent", "handleMirrorCommentEvent"]);
    expect((eventHandlers().get("issue.updated") ?? []).map((handler) => handler.name)).toEqual([
      "handleStatusPaperclipEvent",
      "handleOwnerEvent",
    ]);
  });
});

describe("config validation", () => {
  it("accepts a complete config and reports what is missing", async () => {
    expect(await plugin.definition.onValidateConfig?.(config)).toEqual({ ok: true });
    const result = await plugin.definition.onValidateConfig?.({ routing: { leads: {}, projects: { x: "nobody" } } });
    expect(result?.ok).toBe(false);
    expect(result?.errors).toEqual(
      expect.arrayContaining([
        "linearOrganizationId is required",
        "webhookSecret must be a secret reference",
        "linearClientId is required",
        "linearClientSecret must be a secret reference",
        "project x routes to unknown lead nobody",
      ]),
    );
  });
});
