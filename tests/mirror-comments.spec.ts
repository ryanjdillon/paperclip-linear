import { beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { commentKey, handleCommentEvent } from "../src/comments.js";
import type { LinearConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { syncMirror } from "../src/mirror.js";
import { handleMirrorComment, MIRROR_COMMENT_PREFIX } from "../src/mirror-comments.js";
import { clearMirrorCaches, ownerMirrorKey, type MirrorRecord } from "../src/mirror-state.js";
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
