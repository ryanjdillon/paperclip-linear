import { beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { commentKey, handleCommentEvent, importedCommentBody, isImportedCommentBody } from "../src/comments.js";
import type { LinearConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { syncMirror } from "../src/mirror.js";
import { handleMirrorComment, MIRROR_COMMENT_PREFIX, OWNER_ANSWER_PREFIX } from "../src/mirror-comments.js";
import { clearMirrorCaches, ownerMirrorKey, type MirrorRecord } from "../src/mirror-state.js";
import { ownerIssueUuid } from "../src/owner-rule.js";
import { teamIssueUuid } from "../src/team-rule.js";
import { handleMirrorCommentEvent, tokenSources } from "../src/worker.js";
import { appUserId, companyId, config, fakeLinear, humanComment, ownerIssue, type FakeComment } from "./fakes.js";

const label = (name: string) => ({ id: `pl-${name}`, companyId, name, color: "#000", createdAt: new Date(), updatedAt: new Date() });
const teamIssue = (id: string) => ownerIssue(id, { assigneeUserId: null, labels: [label("linear:BRY")] });
const mirrorConfig = (mode: LinearConfig["mode"] = "act") =>
  config(mode, {
    mirrorTeams: { BRY: { teamId: "team-bry" } },
    ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner" },
  });

function commentEvent(commentId: string, actorType: PluginEvent["actorType"], eventId = `e-${commentId}`): PluginEvent {
  return {
    eventId,
    eventType: "issue.comment.created",
    occurredAt: "2026-12-11T08:00:00Z",
    actorType,
    actorId: actorType === "agent" ? "agent-ceo" : "user-owner",
    companyId,
    entityId: "pc-1",
    entityType: "issue",
    payload: { commentId },
  };
}

describe("agent comments on mirrored issues", () => {
  let harness: ReturnType<typeof createTestHarness>;
  let linear: ReturnType<typeof fakeLinear>;
  let deps: { ctx: typeof harness.ctx; linear: typeof linear.api; companyId: string; config: LinearConfig };
  const linearId = teamIssueUuid(companyId, "pc-1");

  beforeEach(async () => {
    clearMirrorCaches();
    harness = createTestHarness({ manifest });
    linear = fakeLinear({ labels: [], projectId: null });
    deps = { ctx: harness.ctx, linear: linear.api, companyId, config: mirrorConfig() };
    harness.seed({ issues: [teamIssue("pc-1")] });
    await syncMirror(deps, (await harness.ctx.issues.get("pc-1", companyId))!);
  });

  it("posts an agent's comment to the Linear issue once", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "The CA moved to ECDSA P-384.", companyId);
    expect(await handleMirrorComment(deps, commentEvent(comment.id, "agent"))).toBe("posted");
    expect(await handleMirrorComment(deps, commentEvent(comment.id, "agent", "e-replay"))).toBe("duplicate");
    expect(linear.createdComments).toEqual([{ issueId: linearId, body: `${MIRROR_COMMENT_PREFIX}\n\nThe CA moved to ECDSA P-384.` }]);
  });

  it("posts one comment when the host gives the same event twice at the same time (DIL-1181)", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "Plan research and filing complete.", companyId);
    const e = commentEvent(comment.id, "agent");
    const outcomes = await Promise.all([handleMirrorComment(deps, e), handleMirrorComment(deps, e)]);
    expect(outcomes.sort()).toEqual(["duplicate", "posted"]);
    expect(linear.createdComments).toHaveLength(1);
  });

  it("does not send a comment that the import added, or a person's comment", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "ryan commented in Linear", companyId);
    expect(await handleMirrorComment(deps, commentEvent(comment.id, "plugin"))).toBe("skipped");
    expect(await handleMirrorComment(deps, commentEvent(comment.id, "user"))).toBe("skipped");
    expect(linear.createdComments).toEqual([]);
  });

  it("does not import its own posted comment back from Linear", async () => {
    // Linear answers the comment query with what it stored for the post.
    const stored: FakeComment[] = [];
    linear = fakeLinear({ labels: [], projectId: null }, [], stored);
    const roundTrip = { ...deps, linear: linear.api };
    const comment = await harness.ctx.issues.createComment("pc-1", "Filed BRY-746.", companyId);
    expect(await handleMirrorComment(roundTrip, commentEvent(comment.id, "agent"))).toBe("posted");
    const [posted] = linear.createdComments;
    stored.push(
      humanComment("lin-c-1", {
        issueId: posted.issueId,
        body: posted.body,
        url: "https://linear.app/x/issue/BRY-746#comment-lin-c-1",
        user: { id: appUserId, name: "Paperclip", displayName: "paperclip", app: true },
      }),
    );
    const before = (await harness.ctx.issues.listComments("pc-1", companyId)).length;
    expect(await handleCommentEvent(roundTrip, { action: "create", data: { id: "lin-c-1", issueId: posted.issueId } })).toBe("by_app");
    expect(await harness.ctx.issues.listComments("pc-1", companyId)).toHaveLength(before);
    expect(harness.getState(commentKey("lin-c-1"))).toBeUndefined();
  });

  it("sends no comment to a closed mirror or to an owner item that went back to an agent", async () => {
    const record = harness.getState(ownerMirrorKey("pc-1")) as MirrorRecord;
    const comment = await harness.ctx.issues.createComment("pc-1", "One more thing.", companyId);
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), { ...record, closed: { by: "linear", status: "done", at: "x", applied: true } } satisfies MirrorRecord);
    expect(await handleMirrorComment(deps, commentEvent(comment.id, "agent"))).toBe("skipped");
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), { ...record, movedAwayAt: "x" } satisfies MirrorRecord);
    expect(await handleMirrorComment(deps, commentEvent(comment.id, "agent", "e-2"))).toBe("skipped");
    expect(linear.createdComments).toEqual([]);
  });

  it("posts nothing for an issue that is not mirrored, and nothing in observe mode", async () => {
    harness.seed({ issues: [ownerIssue("pc-2", { assigneeUserId: null, assigneeAgentId: "agent-ceo" })] });
    const other = await harness.ctx.issues.createComment("pc-2", "Working on it.", companyId);
    expect(await handleMirrorComment(deps, { ...commentEvent(other.id, "agent"), entityId: "pc-2" })).toBe("unlinked");
    const comment = await harness.ctx.issues.createComment("pc-1", "Noted.", companyId);
    expect(await handleMirrorComment({ ...deps, config: mirrorConfig("observe") }, commentEvent(comment.id, "agent"))).toBe("observed");
    expect(linear.createdComments).toEqual([]);
  });

  it("posts through the worker for a company with a mirror rule", async () => {
    tokenSources.clear();
    const raw = {
      linearOrganizationId: "org-1",
      webhookSecret: { type: "secret_ref", secretId: "s1" },
      linearClientId: "client-comments",
      linearClientSecret: { type: "secret_ref", secretId: "s2" },
      mode: "act",
      mirrorTeams: { BRY: { teamId: "team-bry" } },
    };
    const worker = createTestHarness({ manifest, config: raw });
    worker.seed({ issues: [teamIssue("pc-1")] });
    const workerLinear = fakeLinear({ labels: [], projectId: null });
    await syncMirror({ ctx: worker.ctx, linear: workerLinear.api, companyId, config: mirrorConfig() }, (await worker.ctx.issues.get("pc-1", companyId))!);
    const comment = await worker.ctx.issues.createComment("pc-1", "Filed.", companyId);
    await handleMirrorCommentEvent(worker.ctx, commentEvent(comment.id, "agent"), workerLinear.fetch);
    expect(workerLinear.createdComments).toEqual([{ issueId: linearId, body: `${MIRROR_COMMENT_PREFIX}\n\nFiled.` }]);
  });
});

describe("the owner's answers on owner items", () => {
  let harness: ReturnType<typeof createTestHarness>;
  let linear: ReturnType<typeof fakeLinear>;
  let deps: { ctx: typeof harness.ctx; linear: typeof linear.api; companyId: string; config: LinearConfig };
  const linearId = ownerIssueUuid(companyId, "pc-1");
  const answerConfig = (answerActorIds?: string[]) =>
    config("act", {
      ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner", ...(answerActorIds ? { answerActorIds } : {}) },
    });
  const event = (commentId: string, actorType: PluginEvent["actorType"], actorId: string, eventId = `e-${commentId}`): PluginEvent => ({
    ...commentEvent(commentId, actorType, eventId),
    actorId,
  });

  beforeEach(async () => {
    clearMirrorCaches();
    harness = createTestHarness({ manifest });
    linear = fakeLinear({ labels: [], projectId: null });
    deps = { ctx: harness.ctx, linear: linear.api, companyId, config: answerConfig(["relay-1"]) };
    harness.seed({ issues: [ownerIssue("pc-1", { createdByAgentId: "agent-ceo" })] });
    await syncMirror(deps, (await harness.ctx.issues.get("pc-1", companyId))!);
    linear.createdComments.length = 0;
  });

  it("posts a person's comment once, as the owner's answer", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "Option B.", companyId);
    expect(await handleMirrorComment(deps, event(comment.id, "user", "user-owner"))).toBe("posted");
    expect(await handleMirrorComment(deps, event(comment.id, "user", "user-owner", "e-replay"))).toBe("duplicate");
    expect(linear.createdComments).toEqual([{ issueId: linearId, body: `${OWNER_ANSWER_PREFIX}\n\nOption B.` }]);
  });

  it("posts a comment of an allowlisted actor once, as an answer, also when the actor is an agent", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "Option A.", companyId);
    expect(await handleMirrorComment(deps, event(comment.id, "agent", "relay-1"))).toBe("posted");
    expect(await handleMirrorComment(deps, event(comment.id, "agent", "relay-1", "e-replay"))).toBe("duplicate");
    expect(linear.createdComments).toEqual([{ issueId: linearId, body: `${OWNER_ANSWER_PREFIX}\n\nOption A.` }]);
  });

  it("posts an allowlisted plugin actor's comment as an answer, and other plugin comments not at all", async () => {
    const relay = await harness.ctx.issues.createComment("pc-1", "Option C.", companyId);
    expect(await handleMirrorComment(deps, event(relay.id, "plugin", "relay-1"))).toBe("posted");
    const other = await harness.ctx.issues.createComment("pc-1", "A note.", companyId);
    expect(await handleMirrorComment(deps, event(other.id, "plugin", "another-plugin"))).toBe("skipped");
    expect(linear.createdComments).toEqual([{ issueId: linearId, body: `${OWNER_ANSWER_PREFIX}\n\nOption C.` }]);
  });

  it("never sends back a comment that the import added, even from an allowlisted actor", async () => {
    const body = importedCommentBody("Ryan", "owner", "lin-owner", "https://linear.app/x/issue/BUS-1#comment-1", "Go with B.");
    const imported = await harness.ctx.issues.createComment("pc-1", body, companyId);
    expect(await handleMirrorComment(deps, event(imported.id, "plugin", "relay-1"))).toBe("skipped");
    expect(await handleMirrorComment(deps, event(imported.id, "user", "user-owner", "e-2"))).toBe("skipped");
    expect(linear.createdComments).toEqual([]);
  });

  it("keeps an agent's own comment as an agent comment when the agent is not allowlisted", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "I will wait for the answer.", companyId);
    expect(await handleMirrorComment(deps, event(comment.id, "agent", "agent-ceo"))).toBe("posted");
    expect(linear.createdComments).toEqual([{ issueId: linearId, body: `${MIRROR_COMMENT_PREFIX}\n\nI will wait for the answer.` }]);
  });

  it("keeps an answer in Paperclip while the mirror is pending, and does not import the posted answer back", async () => {
    const record = harness.getState(ownerMirrorKey("pc-1")) as MirrorRecord;
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), { ...record, status: "pending" } satisfies MirrorRecord);
    const early = await harness.ctx.issues.createComment("pc-1", "Option A.", companyId);
    expect(await handleMirrorComment(deps, event(early.id, "user", "user-owner"))).toBe("unlinked");
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), record);

    const stored: FakeComment[] = [];
    linear = fakeLinear({ labels: [], projectId: null }, [], stored);
    const roundTrip = { ...deps, linear: linear.api };
    const comment = await harness.ctx.issues.createComment("pc-1", "Option B.", companyId);
    expect(await handleMirrorComment(roundTrip, event(comment.id, "user", "user-owner"))).toBe("posted");
    const [posted] = linear.createdComments;
    stored.push(
      humanComment("lin-c-2", {
        issueId: posted.issueId,
        body: posted.body,
        url: "https://linear.app/x/issue/BUS-1#comment-lin-c-2",
        user: { id: appUserId, name: "Paperclip", displayName: "paperclip", app: true },
      }),
    );
    const before = (await harness.ctx.issues.listComments("pc-1", companyId)).length;
    expect(await handleCommentEvent(roundTrip, { action: "create", data: { id: "lin-c-2", issueId: posted.issueId } })).toBe("by_app");
    expect(await harness.ctx.issues.listComments("pc-1", companyId)).toHaveLength(before);
  });

  it("keeps another person's comment in Paperclip", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "I think B too.", companyId);
    expect(await handleMirrorComment(deps, event(comment.id, "user", "user-other"))).toBe("skipped");
    expect(linear.createdComments).toEqual([]);
  });

  it("skips an event without a comment id, also when a newer agent comment exists", async () => {
    await harness.ctx.issues.createComment("pc-1", "Option B.", companyId);
    await harness.ctx.issues.createComment("pc-1", "Agent progress.", companyId);
    const noId = { ...event("x", "user", "user-owner"), payload: {} };
    expect(await handleMirrorComment(deps, noId)).toBe("skipped");
    expect(linear.createdComments).toEqual([]);
  });

  it("posts a relay's agent comment as an agent comment when the relay is not allowlisted", async () => {
    const comment = await harness.ctx.issues.createComment("pc-1", "Option B.", companyId);
    const noAllowlist = { ...deps, config: answerConfig() };
    expect(await handleMirrorComment(noAllowlist, event(comment.id, "agent", "relay-1"))).toBe("posted");
    expect(linear.createdComments).toEqual([{ issueId: linearId, body: `${MIRROR_COMMENT_PREFIX}\n\nOption B.` }]);
  });
});

describe("isImportedCommentBody", () => {
  it("matches the import's own text", () => {
    expect(isImportedCommentBody(importedCommentBody("Ryan", "owner", "lin-1", "https://linear.app/x#c", "Go."))).toBe(true);
    expect(isImportedCommentBody(importedCommentBody("Ann (Ops)", "member", "lin-2", "https://linear.app/x#c", ""))).toBe(true);
  });

  it("does not match a person's text that only mentions the shape", () => {
    expect(isImportedCommentBody("As before:\nRyan (owner; linear:lin-1) commented in Linear (https://x):\n\nGo.")).toBe(false);
    expect(isImportedCommentBody("Ryan (owner) commented in Linear yesterday.")).toBe(false);
    expect(isImportedCommentBody("Ann (Ops) said B.")).toBe(false);
  });

  it("matches a pasted import first line, which is why a person's paste is skipped and logged", () => {
    // A person who pastes an import's first line as the start of a comment
    // is skipped; the debug log names the actor.
    expect(isImportedCommentBody("Ryan (owner; linear:lin-1) commented in Linear (https://x):")).toBe(true);
  });
});

describe("the worker passes owner answers to the handler", () => {
  it("posts a user event, and skips one without a comment id", async () => {
    tokenSources.clear();
    clearMirrorCaches();
    const raw = {
      linearOrganizationId: "org-1",
      webhookSecret: { type: "secret_ref", secretId: "s1" },
      linearClientId: "client-answers",
      linearClientSecret: { type: "secret_ref", secretId: "s2" },
      mode: "act",
      ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner" },
    };
    const worker = createTestHarness({ manifest, config: raw });
    worker.seed({ issues: [ownerIssue("pc-1", { createdByAgentId: "agent-ceo" })] });
    const workerLinear = fakeLinear({ labels: [], projectId: null });
    const ownerConfig = config("act", { ownerQueue: raw.ownerQueue });
    await syncMirror({ ctx: worker.ctx, linear: workerLinear.api, companyId, config: ownerConfig }, (await worker.ctx.issues.get("pc-1", companyId))!);
    workerLinear.createdComments.length = 0;
    const comment = await worker.ctx.issues.createComment("pc-1", "Option B.", companyId);
    const userEvent = { ...commentEvent(comment.id, "user"), actorId: "user-owner" };
    await handleMirrorCommentEvent(worker.ctx, { ...userEvent, payload: {} }, workerLinear.fetch);
    expect(workerLinear.createdComments).toEqual([]);
    await handleMirrorCommentEvent(worker.ctx, userEvent, workerLinear.fetch);
    expect(workerLinear.createdComments).toEqual([{ issueId: ownerIssueUuid(companyId, "pc-1"), body: `${OWNER_ANSWER_PREFIX}\n\nOption B.` }]);
  });
});
