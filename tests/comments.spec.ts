import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { commentKey, handleCommentEvent } from "../src/comments.js";
import { handleAgentSessionEvent, sessionKey, type SessionLink } from "../src/intake.js";
import manifest from "../src/manifest.js";
import { appUserId, companyId, config, created, fakeLinear, humanComment, type FakeComment } from "./fakes.js";

/** A Linear `Comment` create delivery for a comment on the delegated issue. */
function commentEvent(id = "lin-comment-1", issueId = "lin-issue-1", action = "create") {
  return { type: "Comment", action, data: { id, issueId, body: "ignored: the import reads the comment from Linear" } };
}

describe("Linear comment import", () => {
  let harness: ReturnType<typeof createTestHarness>;

  beforeEach(() => {
    harness = createTestHarness({ manifest });
  });

  /** Route the delegated issue to a Paperclip task, as intake does, and return the task id. */
  async function linkedTask(comments: FakeComment[], mode: "observe" | "act" = "act") {
    const linear = fakeLinear({ labels: [], projectId: "lin-website" }, [], comments);
    const deps = { ctx: harness.ctx, linear: linear.api, companyId, config: config(mode) };
    await handleAgentSessionEvent({ ...deps, config: config("act") }, created);
    const taskId = (harness.getState(sessionKey("sess-1")) as SessionLink).paperclipIssueId!;
    return { linear, deps, taskId };
  }

  it("adds a person's comment to the linked task, with the author and a link, and wakes the agent", async () => {
    const { linear, deps, taskId } = await linkedTask([humanComment()]);
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");

    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported");

    const comments = await harness.ctx.issues.listComments(taskId, companyId);
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toBe(
      "ryan commented in Linear (https://linear.app/x/issue/DIL-1#comment-lin-comment-1):\n\nUse the DevKitC-1 footprint.",
    );
    expect(wake).toHaveBeenCalledWith(taskId, companyId, { reason: "Comment in Linear", idempotencyKey: "linear-comment:lin-comment-1" });
    expect(harness.getState(commentKey("lin-comment-1"))).toMatchObject({ taskId, paperclipCommentId: comments[0].id });
    expect(linear.commentQueries).toEqual(["lin-comment-1"]);
  });

  it("imports a comment that Linear delivers again only once", async () => {
    const { linear, deps, taskId } = await linkedTask([humanComment()]);
    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported");
    expect(await handleCommentEvent(deps, commentEvent())).toBe("duplicate_comment");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(1);
    expect(linear.commentQueries).toHaveLength(1);
  });

  it("imports a comment once when two deliveries of it arrive at the same time", async () => {
    const { deps, taskId } = await linkedTask([humanComment()]);
    const outcomes = await Promise.all([handleCommentEvent(deps, commentEvent()), handleCommentEvent(deps, commentEvent())]);
    expect(outcomes.sort()).toEqual(["duplicate_comment", "imported"]);
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(1);
  });

  it("does not import a comment that the app wrote", async () => {
    const own = humanComment("lin-comment-1", { user: { id: appUserId, name: "paperclip", displayName: "paperclip", app: true } });
    const { deps, taskId } = await linkedTask([own]);
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
    expect(await handleCommentEvent(deps, commentEvent())).toBe("by_app");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    expect(harness.getState(commentKey("lin-comment-1"))).toBeUndefined();
  });

  it("does not import a comment in the app's agent session thread, which comes as a prompt", async () => {
    const session = { appUser: { id: appUserId } };
    const root = humanComment("root", { user: { id: "linear", name: "Linear", displayName: "Linear", app: false }, agentSession: session });
    const reply = humanComment("reply", { parent: { agentSession: session } });
    const { deps, taskId } = await linkedTask([root, reply]);
    expect(await handleCommentEvent(deps, commentEvent("root"))).toBe("session_thread");
    expect(await handleCommentEvent(deps, commentEvent("reply"))).toBe("session_thread");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toEqual([]);
  });

  it("imports a reply in another app's agent session thread", async () => {
    const reply = humanComment("lin-comment-1", { parent: { agentSession: { appUser: { id: "other-app" } } } });
    const { deps } = await linkedTask([reply]);
    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported");
  });

  it("does not import a comment by another app, a bot, or no user", async () => {
    const otherApp = humanComment("c-app", { user: { id: "other-app", name: "GitHub", displayName: "GitHub", app: true } });
    const bot = humanComment("c-bot", { user: null, botActor: { name: "Slack" } });
    const nobody = humanComment("c-none", { user: null });
    const { deps, taskId } = await linkedTask([otherApp, bot, nobody]);
    for (const id of ["c-app", "c-bot", "c-none"]) expect(await handleCommentEvent(deps, commentEvent(id))).toBe("not_human");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toEqual([]);
  });

  it("ignores a comment on an issue with no link, without a call to Linear", async () => {
    const { linear, deps } = await linkedTask([humanComment("c-other", { issueId: "lin-issue-other" })]);
    const tokensBefore = linear.tokenCount();
    expect(await handleCommentEvent(deps, commentEvent("c-other", "lin-issue-other"))).toBe("unlinked");
    expect(linear.commentQueries).toEqual([]);
    expect(linear.tokenCount()).toBe(tokensBefore);
  });

  it("ignores a comment on an issue that waits for the owner to name a lead", async () => {
    const linear = fakeLinear({ labels: [], projectId: null }, [], [humanComment()]);
    const deps = { ctx: harness.ctx, linear: linear.api, companyId, config: config() };
    expect(await handleAgentSessionEvent(deps, created)).toBe("asked");
    expect(await handleCommentEvent(deps, commentEvent())).toBe("unlinked");
  });

  it("ignores comment updates and removals, and deliveries without a comment or issue id", async () => {
    const { linear, deps } = await linkedTask([humanComment()]);
    expect(await handleCommentEvent(deps, commentEvent("lin-comment-1", "lin-issue-1", "update"))).toBe("ignored");
    expect(await handleCommentEvent(deps, commentEvent("lin-comment-1", "lin-issue-1", "remove"))).toBe("ignored");
    expect(await handleCommentEvent(deps, { type: "Comment", action: "create", data: { id: "lin-comment-1" } })).toBe("ignored");
    expect(linear.commentQueries).toEqual([]);
  });

  it("writes nothing in observe mode", async () => {
    const { deps, taskId } = await linkedTask([humanComment()], "observe");
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
    expect(await handleCommentEvent(deps, commentEvent())).toBe("observed");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    expect(harness.getState(commentKey("lin-comment-1"))).toBeUndefined();
  });

  it("adds the comment to a closed task without a wake", async () => {
    const { deps, taskId } = await linkedTask([humanComment()]);
    await harness.ctx.issues.update(taskId, { status: "done" }, companyId);
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
  });
});
