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
  CREATE_BACKOFF_MS,
  MAX_CREATE_ATTEMPTS,
  OWNER_CREATE_LIMIT,
  resetOwnerBackoff,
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
import { AppTokenSource, LinearApi, LinearError, LINEAR_TOKEN_URL } from "../src/linear/api.js";
import plugin, { handleOwnerEvent, tokenSources } from "../src/worker.js";
import { companyId, config, fakeLinear, humanComment, ownerIssue } from "./fakes.js";

const queue: OwnerQueueConfig = {
  teamId: "team-1",
  assigneeLinearUserId: "lin-owner",
  paperclipUserId: "user-owner",
  labelName: "owner-question",
};
/** The owner as a Linear comment author. */
const ownerUser = { id: "lin-owner", name: "Ryan", displayName: "ryan", app: false };
const ownerConfig = (mode: LinearConfig["mode"] = "act", extra: Partial<OwnerQueueConfig> = {}) =>
  config(mode, { ownerQueue: { ...queue, ...extra }, paperclipUrl: "https://paperclip.example/" });

/** A Linear `Issue` update delivery whose state changed. */
function stateChange(linearIssueId: string) {
  return { type: "Issue", action: "update", data: { id: linearIssueId }, updatedFrom: { stateId: "st-old" } };
}

describe("owner item eligibility", () => {
  const base = ownerIssue("pc-1");

  it("takes an open issue that an agent assigned to the owner", () => {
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

  it("skips another person's issues and the owner's own issues", () => {
    expect(isOwnerItem({ ...base, assigneeUserId: "user-other" }, queue)).toBe(false);
    expect(isOwnerItem({ ...base, createdByAgentId: null }, queue)).toBe(false);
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

  it("accepts a team, the owner on both sides, and a label", () => {
    const ownerQueue = { teamId: " team-1 ", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner", labelName: "owner-question" };
    expect(parseConfig({ ...required, ownerQueue })).toEqual({ config: expect.objectContaining({ ownerQueue: { ...ownerQueue, teamId: "team-1" } }) });
  });

  it("needs the owner's Paperclip user id", () => {
    expect(parseConfig({ ...required, ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner" } })).toEqual({
      problems: ["ownerQueue.paperclipUserId is required"],
    });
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
        title: "Approve the Q1 budget [PCL-102]",
        description:
          "Pick option A or B.\n\n---\n\nFrom Paperclip: [PCL-102](https://paperclip.example/issues/pc-1). Your comment here goes to the Paperclip issue and wakes the agent that asked.",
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

    it("says nothing when the issue goes to another person", async () => {
      const toOther = await harness.ctx.issues.update("pc-1", { assigneeUserId: "user-other" }, companyId);
      expect(await syncOwnerItem(deps, toOther)).toBe("unchanged");
      expect(linear.createdComments).toEqual([]);
    });

    it("takes an issue opened again after a close off the open list", async () => {
      await syncOwnerItem(deps, await harness.ctx.issues.update("pc-1", { status: "done" }, companyId));
      await harness.ctx.state.set(ownerIndexKey(companyId), ["pc-1"]);
      const reopened = await harness.ctx.issues.update("pc-1", { status: "todo" }, companyId);
      expect(await syncOwnerItem(deps, reopened)).toBe("unchanged");
      expect(harness.getState(ownerIndexKey(companyId))).toEqual([]);
      expect(linear.createInputs).toHaveLength(1);
    });

    it("forgets a Paperclip close whose Linear move failed when the issue is opened again", async () => {
      vi.spyOn(linear.api, "setIssueState").mockRejectedValueOnce(new Error("Linear is down"));
      await expect(syncOwnerItem(deps, await harness.ctx.issues.update("pc-1", { status: "done" }, companyId))).rejects.toThrow("down");
      expect(mirrorOf("pc-1").closed).toMatchObject({ by: "paperclip" });
      const reopened = await harness.ctx.issues.update("pc-1", { status: "todo" }, companyId);
      expect(await syncOwnerItem(deps, reopened)).toBe("unchanged");
      expect(mirrorOf("pc-1").closed).toBeUndefined();
      expect(harness.getState(ownerIndexKey(companyId))).toEqual(["pc-1"]);
      // A later close works again.
      expect(await syncOwnerItem(deps, await harness.ctx.issues.update("pc-1", { status: "done" }, companyId))).toBe("closed_in_linear");
    });

    it("keeps a reopened issue whose Linear move was made out of the open list", async () => {
      // Simulate: closed by Paperclip, Linear moved, the applied mark lost.
      linear.ownerIssues.get(linearId)!.stateType = "completed";
      await harness.ctx.state.set(ownerMirrorKey("pc-1"), { ...mirrorOf("pc-1"), closed: { by: "paperclip", status: "done", at: "x" } });
      const open = (await harness.ctx.issues.get("pc-1", companyId))!;
      expect(await syncOwnerItem(deps, open)).toBe("unchanged");
      expect(mirrorOf("pc-1").closed?.applied).toBe(true);
      expect(harness.getState(ownerIndexKey(companyId))).toEqual([]);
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
        prompt: "The owner answered PCL-102 (issue id pc-1) in Linear (OWN-1). Read the newest comment on PCL-102 and continue.",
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
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1", { user: ownerUser })]);
      const invoke = vi.spyOn(harness.ctx.agents, "invoke");
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported_no_wake");
      expect(await harness.ctx.issues.listComments("pc-1", companyId)).toHaveLength(1);
      expect(invoke).not.toHaveBeenCalled();
    });

    it("keeps the comment and logs a wake that Paperclip refuses", async () => {
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1", { user: ownerUser })]);
      vi.spyOn(harness.ctx.agents, "invoke").mockRejectedValueOnce(new Error("Agent is not invokable in its current state: paused"));
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported_no_wake");
      expect(harness.logs.some((l) => l.message === "Paperclip refused to wake the agent of an owner item")).toBe(true);
    });

    it("adds another person's comment with their true role, and does not wake the agent", async () => {
      const member = { id: "user-kim", name: "Kim Lee", displayName: "kim", app: false };
      const guest = { id: "user-g", name: "Gus", displayName: "gus", app: false, guest: true };
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-kim", { user: member }), commentOn("c-gus", { user: guest })]);
      const invoke = vi.spyOn(harness.ctx.agents, "invoke");
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-kim"))).toBe("imported_no_wake");
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-gus"))).toBe("imported_no_wake");
      const bodies = (await harness.ctx.issues.listComments("pc-1", companyId)).map((c) => c.body.split(" commented")[0]);
      expect(bodies).toEqual(["kim (workspace member, not the owner; linear:user-kim)", "gus (workspace guest, not the owner; linear:user-g)"]);
      expect(invoke).not.toHaveBeenCalled();
    });

    it("imports the owner's comment and wakes the agent when Linear credits a bot", async () => {
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1", { user: ownerUser, botActor: { name: "Hermes" } })]);
      const invoke = vi.spyOn(harness.ctx.agents, "invoke").mockResolvedValue({ runId: "run-1" });
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported");
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it("still skips a bot comment by someone other than the owner", async () => {
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1", { user: null, botActor: { name: "Slack" } })]);
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("not_human");
    });

    it("imports a comment on an owner item whose record is still pending", async () => {
      await harness.ctx.state.set(ownerMirrorKey("pc-1"), { ...mirrorOf("pc-1"), status: "pending" });
      linear = fakeLinear({ labels: [], projectId: null }, [], [commentOn("c-1", { user: ownerUser })]);
      vi.spyOn(harness.ctx.agents, "invoke").mockResolvedValue({ runId: "run-1" });
      expect(await handleCommentEvent({ ...deps, linear: linear.api }, delivery("c-1"))).toBe("imported");
      expect(await harness.ctx.issues.listComments("pc-1", companyId)).toHaveLength(1);
    });
  });

  describe("failed creates", () => {
    const now = 1_765_000_000_000;

    it("backs off after MAX_CREATE_ATTEMPTS failures on an id Linear does not give, and never gives up", async () => {
      // A conflict: the id is taken by an issue that the read cannot see (deleted or archived).
      const issue = await seeded();
      const create = vi.spyOn(linear.api, "createIssue").mockRejectedValue(new LinearError("Linear GraphQL failed: Entity already exists"));
      for (let i = 0; i < MAX_CREATE_ATTEMPTS; i++) expect(await syncOwnerItem(deps, issue, now + i)).toBe("failed");
      expect(mirrorOf("pc-1")).toMatchObject({ status: "pending", attempts: MAX_CREATE_ATTEMPTS, retryAfter: now + 2 + CREATE_BACKOFF_MS });
      expect(await syncOwnerItem(deps, issue, now + 1000)).toBe("waiting");
      expect(await reconcileOwnerQueue(deps, now + 2000)).toMatchObject({ failed: 0, errors: 0 });
      expect(create).toHaveBeenCalledTimes(MAX_CREATE_ATTEMPTS);
      expect(harness.getState(ownerIndexKey(companyId))).toEqual(["pc-1"]);
      // A day later it tries once more; if Linear gives the issue then, it links.
      create.mockRestore();
      expect(await syncOwnerItem(deps, issue, now + 2 + CREATE_BACKOFF_MS)).toBe("linked");
      expect(mirrorOf("pc-1").status).toBe("linked");
    });

    it("does not count a rate-limit refusal as a failed create", async () => {
      const issue = await seeded();
      vi.spyOn(linear.api, "createIssue").mockRejectedValue(new LinearError("Linear GraphQL failed: 429", true));
      for (let i = 0; i < MAX_CREATE_ATTEMPTS + 1; i++) await expect(syncOwnerItem(deps, issue, now)).rejects.toThrow("429");
      expect(mirrorOf("pc-1").attempts).toBeUndefined();
      expect(mirrorOf("pc-1").retryAfter).toBeUndefined();
    });

    it("marks HTTP 429 and RATELIMITED answers as rate limits", async () => {
      const answers = [
        { status: 429, ok: false, json: async () => ({}) },
        { status: 400, ok: false, json: async () => ({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }) },
        { status: 200, ok: true, json: async () => ({ errors: [{ message: "Team not found" }] }) },
      ];
      const results = [];
      for (const answer of answers) {
        const api = new LinearApi(async (url) => (url === LINEAR_TOKEN_URL ? { status: 200, ok: true, json: async () => ({ access_token: "t" }) } : answer), new AppTokenSource(async () => ({ status: 200, ok: true, json: async () => ({ access_token: "t" }) }), "c", "s"));
        results.push(await api.graphql("query X { x }", {}).catch((e: LinearError) => e.rateLimited));
      }
      expect(results).toEqual([true, true, false]);
    });

    it("starts the count again after a config fix", async () => {
      const issue = await seeded();
      // A wrong team in the config fails every create.
      const create = vi.spyOn(linear.api, "createIssue").mockRejectedValue(new LinearError("Linear GraphQL failed: Team not found"));
      for (let i = 0; i < MAX_CREATE_ATTEMPTS; i++) await syncOwnerItem(deps, issue, now);
      expect(await syncOwnerItem(deps, issue, now)).toBe("waiting");
      create.mockRestore();
      expect(await resetOwnerBackoff(harness.ctx, companyId)).toBe(1);
      expect(await syncOwnerItem(deps, issue, now)).toBe("linked");
      expect(linear.createInputs).toHaveLength(1);
    });

    it("keeps the reverse link and the open list when a drop runs during a reset", async () => {
      const issue = await seeded();
      const create = vi.spyOn(linear.api, "createIssue").mockRejectedValue(new LinearError("Linear GraphQL failed: Team not found"));
      for (let i = 0; i < MAX_CREATE_ATTEMPTS; i++) await syncOwnerItem(deps, issue, now);
      create.mockRestore();
      const linearId = mirrorOf("pc-1").linearIssueId;
      // The issue leaves the owner; its sync drops the pending record while a config save resets.
      const away = await harness.ctx.issues.update("pc-1", { assigneeUserId: null, assigneeAgentId: "agent-ceo" }, companyId);
      const [outcome, reset] = await Promise.all([syncOwnerItem(deps, away, now), resetOwnerBackoff(harness.ctx, companyId)]);
      expect([outcome, reset]).toEqual(["not_owner_item", 0]);
      expect(harness.getState(ownerMirrorKey("pc-1"))).toBeUndefined();
      // Back with the owner: a new create writes the reverse link and the list entry.
      const back = await harness.ctx.issues.update("pc-1", { assigneeUserId: "user-owner", assigneeAgentId: null }, companyId);
      expect(await syncOwnerItem(deps, back, now)).toBe("created");
      expect(harness.getState(ownerLinearKey(linearId))).toEqual({ companyId, paperclipIssueId: "pc-1" });
      expect(harness.getState(ownerIndexKey(companyId))).toEqual(["pc-1"]);
    });

    it("writes the reverse link and the list entry again for a reused record that lacks them", async () => {
      const issue = await seeded();
      const linearId = ownerIssueUuid(companyId, "pc-1");
      // As a reset that raced a drop could leave it: a record with no link and no list entry.
      await harness.ctx.state.set(ownerMirrorKey("pc-1"), { companyId, paperclipIssueId: "pc-1", linearIssueId: linearId, status: "pending", createdAt: "x" });
      expect(await syncOwnerItem(deps, issue, now)).toBe("linked");
      expect(harness.getState(ownerLinearKey(linearId))).toEqual({ companyId, paperclipIssueId: "pc-1" });
      expect(harness.getState(ownerIndexKey(companyId))).toEqual(["pc-1"]);
    });

    it("stops the company's run at the first rate-limit refusal", async () => {
      harness.seed({ issues: [ownerIssue("pc-1"), ownerIssue("pc-2"), ownerIssue("pc-3")] });
      const create = vi.spyOn(linear.api, "createIssue").mockRejectedValue(new LinearError("Linear GraphQL failed: 429", true));
      expect(await reconcileOwnerQueue(deps, now)).toMatchObject({ errors: 1, created: 0 });
      expect(create).toHaveBeenCalledTimes(1);
      expect(harness.logs.some((l) => l.message === "Linear rate limit; the owner queue stops this run for the company")).toBe(true);
    });

    it("creates a new owner item in the same run when 50 others wait for their backoff", async () => {
      const waiting = Array.from({ length: OWNER_CREATE_LIMIT }, (_, i) => ownerIssue(`pc-w${i}`));
      harness.seed({ issues: [...waiting, ownerIssue("pc-new")] });
      for (const w of waiting) {
        const record: OwnerMirror = {
          companyId,
          paperclipIssueId: w.id,
          linearIssueId: ownerIssueUuid(companyId, w.id),
          status: "pending",
          createdAt: "x",
          attempts: MAX_CREATE_ATTEMPTS,
          retryAfter: now + CREATE_BACKOFF_MS,
        };
        await harness.ctx.state.set(ownerMirrorKey(w.id), record);
      }
      await harness.ctx.state.set(ownerIndexKey(companyId), waiting.map((w) => w.id));
      expect(await reconcileOwnerQueue(deps, now)).toMatchObject({ created: 1, errors: 0 });
      expect(linear.createInputs).toHaveLength(1);
      expect(mirrorOf("pc-new").status).toBe("linked");
    });

    it("counts failing creates and pending retries against the per-run limit", async () => {
      harness.seed({ issues: Array.from({ length: OWNER_CREATE_LIMIT + 5 }, (_, i) => ownerIssue(`pc-${i}`)) });
      const create = vi.spyOn(linear.api, "createIssue").mockRejectedValue(new Error("Linear is down"));
      await reconcileOwnerQueue(deps, Date.now());
      expect(create).toHaveBeenCalledTimes(OWNER_CREATE_LIMIT);
      await reconcileOwnerQueue(deps, Date.now());
      expect(create).toHaveBeenCalledTimes(2 * OWNER_CREATE_LIMIT);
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
    const { harness, linear } = await emitCreated({ ...raw, ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner" } });
    expect(linear.createInputs).toHaveLength(1);
    expect(harness.logs.find((l) => l.message === "Synced an owner item")?.meta).toMatchObject({ outcome: "created" });
  });

  it("subscribes to issue created and updated events and declares agents.invoke", () => {
    expect(OWNER_EVENTS).toEqual(["issue.created", "issue.updated"]);
    expect(manifest.capabilities).toContain("agents.invoke");
  });

  it("ends the create backoff of pending owner items when the config is saved", async () => {
    const pluginConfig = { ...raw, ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner" } };
    const harness = createTestHarness({ manifest, config: pluginConfig });
    await plugin.definition.setup(harness.ctx);
    const pending: OwnerMirror = { companyId, paperclipIssueId: "pc-1", linearIssueId: "lin-x", status: "pending", createdAt: "x", attempts: 3, retryAfter: Date.now() + 1000 };
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), pending);
    await harness.ctx.state.set(ownerIndexKey(companyId), ["pc-1"]);
    await plugin.definition.onConfigChanged?.(pluginConfig, { companyId });
    const after = harness.getState(ownerMirrorKey("pc-1")) as OwnerMirror;
    expect([after.attempts, after.retryAfter, after.status]).toEqual([undefined, undefined, "pending"]);
  });
});
