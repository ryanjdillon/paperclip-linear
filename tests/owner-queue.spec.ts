import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { Issue } from "@paperclipai/plugin-sdk";
import { commentKey, handleCommentEvent } from "../src/comments.js";
import { parseConfig, type LinearConfig, type OwnerQueueConfig } from "../src/config.js";
import { ORIGIN_KIND } from "../src/intake.js";
import manifest from "../src/manifest.js";
import {
  clearOwnerCaches,
  handleOwnerIssueEvent,
  isOwnerItem,
  OWNER_CREATE_LIMIT,
  OWNER_EVENTS,
  OWNER_PAGE,
  ownerIndexKey,
  ownerIssueUuid,
  ownerLinearKey,
  ownerMirrorKey,
  reconcileOwnerQueue,
  syncOwnerItem,
  type OwnerMirror,
} from "../src/owner-queue.js";
import { handleOwnerEvent, tokenSources } from "../src/worker.js";
import { companyId, config, fakeLinear, humanComment, ownerIssue } from "./fakes.js";

const queue: OwnerQueueConfig = { teamId: "team-1", assigneeLinearUserId: "lin-owner", labelName: "owner-question" };
const ownerConfig = (mode: LinearConfig["mode"] = "act", extra: Partial<OwnerQueueConfig> = {}) =>
  config(mode, { ownerQueue: { ...queue, ...extra }, paperclipUrl: "https://paperclip.example/" });

/** A Linear `Issue` update delivery whose state changed. */
function stateChange(linearIssueId: string) {
  return { type: "Issue", action: "update", data: { id: linearIssueId }, updatedFrom: { stateId: "st-old" } };
}

describe("owner item eligibility", () => {
  const base = ownerIssue("pc-1");

  it("takes an open issue assigned to a person and no agent", () => {
    for (const status of ["backlog", "todo", "in_progress", "in_review", "blocked"] as const) {
      expect(isOwnerItem({ ...base, status }, queue)).toBe(true);
    }
  });

  it("skips closed, agent-assigned, unassigned, hidden, and intake issues", () => {
    expect(isOwnerItem({ ...base, status: "done" }, queue)).toBe(false);
    expect(isOwnerItem({ ...base, status: "cancelled" }, queue)).toBe(false);
    expect(isOwnerItem({ ...base, assigneeUserId: null, assigneeAgentId: "agent-ceo" }, queue)).toBe(false);
    expect(isOwnerItem({ ...base, assigneeUserId: null }, queue)).toBe(false);
    expect(isOwnerItem({ ...base, hiddenAt: new Date() }, queue)).toBe(false);
    expect(isOwnerItem({ ...base, originKind: ORIGIN_KIND }, queue)).toBe(false);
  });

  it("takes only the configured owner's issues when paperclipUserId is set", () => {
    const owned = { ...queue, paperclipUserId: "user-owner" };
    expect(isOwnerItem(base, owned)).toBe(true);
    expect(isOwnerItem({ ...base, assigneeUserId: "user-other" }, owned)).toBe(false);
  });
});

describe("owner queue config", () => {
  const required = {
    linearOrganizationId: "org-1",
    webhookSecret: { type: "secret_ref", secretId: "s1" },
    linearClientId: "client-1",
    linearClientSecret: { type: "secret_ref", secretId: "s2" },
  };

  it("is off when absent or empty", () => {
    for (const raw of [required, { ...required, ownerQueue: {} }, { ...required, ownerQueue: { teamId: "" } }]) {
      const result = parseConfig(raw);
      expect("config" in result && "ownerQueue" in result.config).toBe(false);
    }
  });

  it("accepts a team, the owner, and a label", () => {
    const result = parseConfig({ ...required, ownerQueue: { teamId: " team-1 ", assigneeLinearUserId: "lin-owner", labelName: "owner-question" } });
    expect(result).toEqual({ config: expect.objectContaining({ ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", labelName: "owner-question" } }) });
  });

  it("reports what is missing or wrong", () => {
    expect(parseConfig({ ...required, ownerQueue: { labelId: "l1", labelName: "x", color: "red", paperclipUserId: 3 } })).toEqual({
      problems: [
        "ownerQueue.color is not a known field",
        "ownerQueue.paperclipUserId must be a non-empty string",
        "ownerQueue.teamId is required",
        "ownerQueue.assigneeLinearUserId is required",
        "ownerQueue needs labelId or labelName, not both",
      ],
    });
    expect(parseConfig({ ...required, ownerQueue: "team-1" })).toEqual({ problems: ["ownerQueue must be an object"] });
  });
});

describe("owner queue", () => {
  let harness: ReturnType<typeof createTestHarness>;
  let linear: ReturnType<typeof fakeLinear>;
  let deps: { ctx: typeof harness.ctx; linear: typeof linear.api; companyId: string; config: LinearConfig };

  beforeEach(() => {
    clearOwnerCaches();
    harness = createTestHarness({ manifest });
    linear = fakeLinear({ labels: [], projectId: null });
    deps = { ctx: harness.ctx, linear: linear.api, companyId, config: ownerConfig() };
  });

  async function seeded(id = "pc-1", extra: Partial<Issue> = {}) {
    harness.seed({ issues: [ownerIssue(id, extra)] });
    return (await harness.ctx.issues.get(id, companyId))!;
  }

  const mirrorOf = (id: string) => harness.getState(ownerMirrorKey(id)) as OwnerMirror;

  it("does nothing when the owner queue is not configured", async () => {
    const issue = await seeded();
    const off = { ...deps, config: config() };
    expect(await syncOwnerItem(off, issue)).toBe("off");
    expect(await reconcileOwnerQueue(off, Date.now())).toMatchObject({ listed: 0, created: 0 });
    expect(linear.tokenCount()).toBe(0);
  });

  it("creates one Linear issue for an owner item, assigned to the owner, with a link back", async () => {
    const issue = await seeded();
    expect(await syncOwnerItem(deps, issue)).toBe("created");

    const id = ownerIssueUuid(companyId, "pc-1");
    expect(linear.createInputs).toEqual([
      {
        id,
        teamId: "team-1",
        title: "PCL-102: Approve the Q1 budget",
        description:
          "Pick option A or B.\n\n---\n\nFrom Paperclip: [PCL-102](https://paperclip.example/issues/pc-1). A comment here goes to the Paperclip issue and wakes the agent that created it.",
        assigneeId: "lin-owner",
        labelIds: ["label-team"],
      },
    ]);
    expect(mirrorOf("pc-1")).toMatchObject({ status: "linked", linearIssueId: id, identifier: "OWN-1" });
    expect(harness.getState(ownerLinearKey(id))).toEqual({ companyId, paperclipIssueId: "pc-1" });
    expect(harness.getState(ownerIndexKey(companyId))).toEqual(["pc-1"]);
  });

  it("gives the same Linear id for the same issue, and a v4 UUID", () => {
    expect(ownerIssueUuid(companyId, "pc-1")).toBe(ownerIssueUuid(companyId, "pc-1"));
    expect(ownerIssueUuid(companyId, "pc-1")).not.toBe(ownerIssueUuid(companyId, "pc-2"));
    expect(ownerIssueUuid(companyId, "pc-1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("creates the issue once when it runs again", async () => {
    const issue = await seeded();
    await syncOwnerItem(deps, issue);
    expect(await syncOwnerItem(deps, issue)).toBe("unchanged");
    expect((await reconcileOwnerQueue(deps, Date.now())).created).toBe(0);
    expect(linear.createInputs).toHaveLength(1);
  });

  it("creates the issue once when an event and the reconcile job run at the same time", async () => {
    const issue = await seeded();
    const [outcome, report] = await Promise.all([syncOwnerItem(deps, issue), reconcileOwnerQueue(deps, Date.now())]);
    expect(linear.createInputs).toHaveLength(1);
    expect([outcome, report.created]).toEqual(["created", 0]);
  });

  it("links the issue without a second create when Linear made it but the answer was lost", async () => {
    const issue = await seeded();
    linear.faults.loseCreateAnswer = true;
    expect(await syncOwnerItem(deps, issue)).toBe("linked");
    expect(linear.createInputs).toHaveLength(1);
    expect(mirrorOf("pc-1")).toMatchObject({ status: "linked", identifier: "OWN-1" });
  });

  it("links the issue on the next run without a second create when the record failed after the create", async () => {
    const issue = await seeded();
    const set = harness.ctx.state.set.bind(harness.ctx.state);
    vi.spyOn(harness.ctx.state, "set").mockImplementation(async (key, value) => {
      if ((value as Partial<OwnerMirror>)?.status === "linked") throw new Error("host unavailable");
      return set(key, value);
    });
    await expect(syncOwnerItem(deps, issue)).rejects.toThrow("host unavailable");
    expect(mirrorOf("pc-1").status).toBe("pending");
    vi.mocked(harness.ctx.state.set).mockRestore();
    expect((await reconcileOwnerQueue(deps, Date.now())).errors).toBe(0);
    expect(linear.createInputs).toHaveLength(1);
    expect(mirrorOf("pc-1")).toMatchObject({ status: "linked", identifier: "OWN-1" });
  });

  it("links the issue that another worker created with the same id", async () => {
    const issue = await seeded();
    const id = ownerIssueUuid(companyId, "pc-1");
    linear.ownerIssues.set(id, { id, identifier: "OWN-9", url: "https://linear.app/x/issue/OWN-9", stateType: "backlog" });
    const pending: OwnerMirror = { companyId, paperclipIssueId: "pc-1", linearIssueId: id, status: "pending", createdAt: "2026-12-09T08:00:00Z" };
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), pending);
    expect(await syncOwnerItem(deps, issue)).toBe("unchanged");
    expect(linear.createInputs).toEqual([]);
    expect(mirrorOf("pc-1")).toMatchObject({ status: "linked", identifier: "OWN-9" });
  });

  it("drops a pending record whose issue left the owner before Linear made it", async () => {
    const issue = await seeded("pc-1", { assigneeUserId: null, assigneeAgentId: "agent-ceo" });
    const id = ownerIssueUuid(companyId, "pc-1");
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), { companyId, paperclipIssueId: "pc-1", linearIssueId: id, status: "pending", createdAt: "x" });
    await harness.ctx.state.set(ownerIndexKey(companyId), ["pc-1"]);
    expect(await syncOwnerItem(deps, issue)).toBe("not_owner_item");
    expect(harness.getState(ownerMirrorKey("pc-1"))).toBeUndefined();
    expect(harness.getState(ownerIndexKey(companyId))).toEqual([]);
  });

  it("writes nothing in observe mode", async () => {
    const issue = await seeded();
    expect(await syncOwnerItem({ ...deps, config: ownerConfig("observe") }, issue)).toBe("observed");
    expect(linear.createInputs).toEqual([]);
    expect(harness.getState(ownerMirrorKey("pc-1"))).toBeUndefined();
  });

  it("uses a configured label id without a label lookup, and no label when none is set", async () => {
    await syncOwnerItem({ ...deps, config: ownerConfig("act", { labelName: undefined, labelId: "label-x" }) }, await seeded("pc-1"));
    await syncOwnerItem({ ...deps, config: ownerConfig("act", { labelName: undefined }) }, await seeded("pc-2"));
    expect(linear.createInputs.map((i) => i.labelIds)).toEqual([["label-x"], undefined]);
  });

  describe("closing", () => {
    let issue: Issue;
    let linearId: string;

    beforeEach(async () => {
      issue = await seeded();
      await syncOwnerItem(deps, issue);
      linearId = mirrorOf("pc-1").linearIssueId;
    });

    it("completes the Linear issue when the Paperclip issue is done, once", async () => {
      const done = await harness.ctx.issues.update("pc-1", { status: "done" }, companyId);
      expect(await syncOwnerItem(deps, done)).toBe("closed_in_linear");
      expect(linear.stateMoves).toEqual([{ id: linearId, stateId: "st-completed" }]);
      expect(await syncOwnerItem(deps, done)).toBe("unchanged");
      expect(linear.stateMoves).toHaveLength(1);
      expect(harness.getState(ownerIndexKey(companyId))).toEqual([]);
    });

    it("cancels the Linear issue when the Paperclip issue is cancelled", async () => {
      const cancelled = await harness.ctx.issues.update("pc-1", { status: "cancelled" }, companyId);
      expect(await syncOwnerItem(deps, cancelled)).toBe("closed_in_linear");
      expect(linear.stateMoves).toEqual([{ id: linearId, stateId: "st-canceled" }]);
    });

    it("ignores the Linear echo of a close from Paperclip", async () => {
      await syncOwnerItem(deps, await harness.ctx.issues.update("pc-1", { status: "done" }, companyId));
      const update = vi.spyOn(harness.ctx.issues, "update");
      expect(await handleOwnerIssueEvent(deps, stateChange(linearId))).toBe("unchanged");
      expect(update).not.toHaveBeenCalled();
    });

    it("closes the Paperclip issue when the owner completes it in Linear, and ignores the echo", async () => {
      linear.ownerIssues.get(linearId)!.stateType = "completed";
      expect(await handleOwnerIssueEvent(deps, stateChange(linearId))).toBe("closed_in_paperclip");
      const closed = (await harness.ctx.issues.get("pc-1", companyId))!;
      expect(closed.status).toBe("done");
      // The Paperclip event of that close.
      expect(await syncOwnerItem(deps, closed)).toBe("unchanged");
      expect(linear.stateMoves).toEqual([]);
      expect(harness.getState(ownerIndexKey(companyId))).toEqual([]);
    });

    it("cancels the Paperclip issue when the owner cancels it in Linear", async () => {
      linear.ownerIssues.get(linearId)!.stateType = "canceled";
      expect(await handleOwnerIssueEvent(deps, stateChange(linearId))).toBe("closed_in_paperclip");
      expect((await harness.ctx.issues.get("pc-1", companyId))?.status).toBe("cancelled");
    });

    it("leaves the Paperclip issue open for other Linear state changes and unknown issues", async () => {
      linear.ownerIssues.get(linearId)!.stateType = "started";
      expect(await handleOwnerIssueEvent(deps, stateChange(linearId))).toBe("open");
      expect(await handleOwnerIssueEvent(deps, stateChange("lin-other"))).toBe("unlinked");
      expect(await handleOwnerIssueEvent({ ...deps, companyId: "company-2" }, stateChange(linearId))).toBe("unlinked");
      expect((await harness.ctx.issues.get("pc-1", companyId))?.status).toBe("todo");
    });

    it("tries a close again when the Paperclip write failed", async () => {
      linear.ownerIssues.get(linearId)!.stateType = "completed";
      vi.spyOn(harness.ctx.issues, "update").mockRejectedValueOnce(new Error("host unavailable"));
      await expect(handleOwnerIssueEvent(deps, stateChange(linearId))).rejects.toThrow("host unavailable");
      const report = await reconcileOwnerQueue(deps, Date.now());
      expect(report.closedInPaperclip).toBe(1);
      expect((await harness.ctx.issues.get("pc-1", companyId))?.status).toBe("done");
    });

    it("catches up closes on both sides in the reconcile job", async () => {
      const second = await seeded("pc-2", { identifier: "PCL-103" });
      await syncOwnerItem(deps, second);
      linear.ownerIssues.get(linearId)!.stateType = "completed";
      await harness.ctx.issues.update("pc-2", { status: "done" }, companyId);
      const report = await reconcileOwnerQueue(deps, Date.now());
      expect(report).toMatchObject({ closedInPaperclip: 1, closedInLinear: 1, errors: 0 });
      expect((await harness.ctx.issues.get("pc-1", companyId))?.status).toBe("done");
      expect(linear.stateMoves).toEqual([{ id: mirrorOf("pc-2").linearIssueId, stateId: "st-completed" }]);
      expect(harness.getState(ownerIndexKey(companyId))).toEqual([]);
    });

    it("comments once when the issue goes back to an agent, and resets when it returns", async () => {
      const toAgent = await harness.ctx.issues.update("pc-1", { assigneeUserId: null, assigneeAgentId: "agent-ceo" }, companyId);
      expect(await syncOwnerItem(deps, toAgent)).toBe("moved_away_noted");
      expect(await syncOwnerItem(deps, toAgent)).toBe("unchanged");
      expect(linear.createdComments).toEqual([
        { issueId: linearId, body: expect.stringContaining("moved back to an agent in Paperclip") },
      ]);
      expect(linear.stateMoves).toEqual([]);
      const back = await harness.ctx.issues.update("pc-1", { assigneeUserId: "user-owner", assigneeAgentId: null }, companyId);
      expect(await syncOwnerItem(deps, back)).toBe("back_with_owner");
      expect(linear.createInputs).toHaveLength(1);
    });
  });

  describe("comments from Linear", () => {
    let linearId: string;

    beforeEach(async () => {
      await syncOwnerItem(deps, await seeded());
      linearId = mirrorOf("pc-1").linearIssueId;
    });

    const commentOn = (id: string, extra = {}) => humanComment(id, { issueId: linearId, ...extra });
    const delivery = (id: string) => ({ type: "Comment", action: "create", data: { id, issueId: linearId } });

    it("adds the owner's answer to the Paperclip issue and wakes the agent that created it", async () => {
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1", { user: { id: "lin-owner", name: "Ryan", displayName: "ryan", app: false } })]);
      const invoke = vi.spyOn(harness.ctx.agents, "invoke").mockResolvedValue({ runId: "run-1" });
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported");
      const comments = await harness.ctx.issues.listComments("pc-1", companyId);
      expect(comments.map((c) => c.body.split(" commented")[0])).toEqual(["ryan (the owner; linear:lin-owner)"]);
      expect(invoke).toHaveBeenCalledWith("agent-ceo", companyId, {
        reason: "Owner answered in Linear",
        prompt: expect.stringContaining("on PCL-102 (issue id pc-1)"),
      });
      expect(harness.getState(commentKey("c-1"))).toMatchObject({ taskId: "pc-1" });
    });

    it("does not import the plugin's own comments, such as the moved-away note", async () => {
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-own", { user: { id: "app-user-1", name: "paperclip", displayName: "paperclip", app: true } })]);
      const invoke = vi.spyOn(harness.ctx.agents, "invoke");
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-own"))).toBe("by_app");
      expect(await harness.ctx.issues.listComments("pc-1", companyId)).toEqual([]);
      expect(invoke).not.toHaveBeenCalled();
    });

    it("adds a comment without a wake when no agent created the issue", async () => {
      harness.seed({ issues: [ownerIssue("pc-1", { createdByAgentId: null })] });
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1")]);
      const invoke = vi.spyOn(harness.ctx.agents, "invoke");
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported_no_wake");
      expect(await harness.ctx.issues.listComments("pc-1", companyId)).toHaveLength(1);
      expect(invoke).not.toHaveBeenCalled();
    });

    it("keeps the comment and logs a wake that Paperclip refuses", async () => {
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1")]);
      vi.spyOn(harness.ctx.agents, "invoke").mockRejectedValueOnce(new Error("Agent is not invokable in its current state: paused"));
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported_no_wake");
      expect(harness.logs.some((l) => l.message === "Paperclip refused to wake the agent of an owner item")).toBe(true);
    });
  });

  describe("reconcile", () => {
    it("backfills open owner items only, across pages", async () => {
      const issues = Array.from({ length: OWNER_PAGE + 2 }, (_, i) => ownerIssue(`pc-${i}`, { identifier: `PCL-${i}` }));
      harness.seed({
        issues: [
          ...issues,
          ownerIssue("pc-agent", { assigneeUserId: null, assigneeAgentId: "agent-ceo" }),
          ownerIssue("pc-done", { status: "done" }),
          ownerIssue("pc-intake", { originKind: ORIGIN_KIND }),
        ],
      });
      const report = await reconcileOwnerQueue(deps, Date.now());
      expect(report).toMatchObject({ listed: OWNER_PAGE + 2, created: OWNER_CREATE_LIMIT, errors: 0 });
      const next = await reconcileOwnerQueue(deps, Date.now());
      expect(next.created).toBe(OWNER_CREATE_LIMIT);
      await reconcileOwnerQueue(deps, Date.now());
      expect(linear.createInputs).toHaveLength(OWNER_PAGE + 2);
      expect(new Set(linear.createInputs.map((i) => i.id)).size).toBe(OWNER_PAGE + 2);
    });

    it("counts owner items in observe mode and writes nothing", async () => {
      await seeded();
      const report = await reconcileOwnerQueue({ ...deps, config: ownerConfig("observe") }, Date.now());
      expect(report).toMatchObject({ listed: 1, observed: 1, created: 0 });
      expect(linear.createInputs).toEqual([]);
    });
  });
});

describe("owner queue through the worker", () => {
  const raw = {
    linearOrganizationId: "org-1",
    webhookSecret: { type: "secret_ref", secretId: "s1" },
    linearClientId: "client-owner",
    linearClientSecret: { type: "secret_ref", secretId: "s2" },
    mode: "act",
  };

  beforeEach(() => {
    clearOwnerCaches();
    tokenSources.clear();
  });

  async function emitCreated(pluginConfig: Record<string, unknown>) {
    const harness = createTestHarness({ manifest, config: pluginConfig });
    harness.seed({ issues: [ownerIssue("pc-1")] });
    const linear = fakeLinear({ labels: [], projectId: null });
    const event = { eventId: "e-1", eventType: "issue.created", occurredAt: "2026-12-09T08:00:00Z", companyId, entityId: "pc-1", payload: {} } as const;
    await handleOwnerEvent(harness.ctx, event, linear.fetch);
    return { harness, linear };
  }

  it("does nothing for a company without ownerQueue, with no call to Linear", async () => {
    const { harness, linear } = await emitCreated(raw);
    expect(linear.tokenCount()).toBe(0);
    expect(harness.getState(ownerMirrorKey("pc-1"))).toBeUndefined();
  });

  it("creates the owner item for an issue event when ownerQueue is set", async () => {
    const { harness, linear } = await emitCreated({ ...raw, ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner" } });
    expect(linear.createInputs).toHaveLength(1);
    expect(harness.logs.find((l) => l.message === "Synced an owner item")?.meta).toMatchObject({ outcome: "created" });
  });

  it("subscribes to issue created and updated events and declares agents.invoke", () => {
    expect(OWNER_EVENTS).toEqual(["issue.created", "issue.updated"]);
    expect(manifest.capabilities).toContain("agents.invoke");
  });
});
