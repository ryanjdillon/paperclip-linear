import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { COMMENT_WAKES_PER_HOUR, commentKey, handleCommentEvent } from "../src/comments.js";
import { handleAgentSessionEvent, sessionKey, type SessionLink } from "../src/intake.js";
import manifest from "../src/manifest.js";
import plugin, { handleLinearWebhook, webhookSecrets } from "../src/worker.js";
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
      "ryan (delegated this issue; linear:user-ryan) commented in Linear (https://linear.app/x/issue/DIL-1#comment-lin-comment-1):\n\nUse the DevKitC-1 footprint.",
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
    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported_no_wake");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
  });
  it("says whether the author delegated the issue, and marks a guest", async () => {
    const member = humanComment("c-member", { user: { id: "user-kim", name: "Kim Lee", displayName: "kim", app: false } });
    const guest = humanComment("c-guest", { user: { id: "user-g", name: "Gus", displayName: "gus", app: false, guest: true } });
    const { deps, taskId } = await linkedTask([member, guest]);
    await handleCommentEvent(deps, commentEvent("c-member"));
    await handleCommentEvent(deps, commentEvent("c-guest"));
    const bodies = (await harness.ctx.issues.listComments(taskId, companyId)).map((c) => c.body.split(" commented")[0]);
    expect(bodies).toEqual([
      "kim (workspace member, not the delegator; linear:user-kim)",
      "gus (workspace guest, not the delegator; linear:user-g)",
    ]);
  });

  it("adds comments past the hourly wake limit without a wake, and wakes again after an hour", async () => {
    const ids = Array.from({ length: COMMENT_WAKES_PER_HOUR + 2 }, (_, i) => `c-${i}`);
    const { deps, taskId } = await linkedTask(ids.map((id) => humanComment(id)));
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
    const now = 1_762_000_000_000;
    const outcomes = [];
    for (const id of ids.slice(0, COMMENT_WAKES_PER_HOUR + 1)) outcomes.push(await handleCommentEvent(deps, commentEvent(id), now));
    expect(outcomes.filter((o) => o === "imported")).toHaveLength(COMMENT_WAKES_PER_HOUR);
    expect(outcomes.at(-1)).toBe("imported_no_wake");
    expect(wake).toHaveBeenCalledTimes(COMMENT_WAKES_PER_HOUR);
    expect(harness.logs.find((l) => l.level === "warn" && l.message.includes("too often"))?.meta).toMatchObject({ taskId });
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(COMMENT_WAKES_PER_HOUR + 1);
    expect(await handleCommentEvent(deps, commentEvent(ids.at(-1)), now + 60 * 60 * 1000)).toBe("imported");
  });

  it("logs a wake that Paperclip does not queue", async () => {
    const { deps, taskId } = await linkedTask([humanComment()]);
    vi.spyOn(harness.ctx.issues, "requestWakeup").mockResolvedValueOnce({ queued: false, runId: null });
    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported_no_wake");
    const log = harness.logs.find((l) => l.message === "Paperclip did not queue a wake for a Linear comment");
    expect(log?.meta).toMatchObject({ commentId: "lin-comment-1", taskId, status: "todo", queued: false });
  });

  it("keeps the comment and logs a wake that Paperclip refuses", async () => {
    const { deps, taskId } = await linkedTask([humanComment()]);
    vi.spyOn(harness.ctx.issues, "requestWakeup").mockRejectedValueOnce(new Error("Issue is blocked by unresolved blockers"));
    expect(await handleCommentEvent(deps, commentEvent())).toBe("imported_no_wake");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(1);
    const log = harness.logs.find((l) => l.level === "error" && l.message === "Paperclip refused a wake for a Linear comment");
    expect(log?.meta).toMatchObject({ commentId: "lin-comment-1", taskId });
  });

  it("logs a comment that Paperclip does not add", async () => {
    const { deps, taskId } = await linkedTask([humanComment()]);
    vi.spyOn(harness.ctx.issues, "createComment").mockRejectedValueOnce(new Error("host unavailable"));
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");
    expect(await handleCommentEvent(deps, commentEvent())).toBe("failed");
    const log = harness.logs.find((l) => l.level === "error" && l.message === "Could not add a Linear comment to its Paperclip task");
    expect(log?.meta).toMatchObject({ commentId: "lin-comment-1", taskId, url: "https://linear.app/x/issue/DIL-1#comment-lin-comment-1" });
    expect(wake).not.toHaveBeenCalled();
  });

  it("imports nothing when Linear cannot give the comment", async () => {
    const { deps, taskId } = await linkedTask([]);
    await expect(handleCommentEvent(deps, commentEvent())).rejects.toThrow("Entity not found");
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toEqual([]);
    expect(harness.getState(commentKey("lin-comment-1"))).toBeUndefined();
  });

  it("picks the newest open task when the issue was delegated more than once", async () => {
    vi.useFakeTimers({ now: 1_762_000_000_000, toFake: ["Date"] });
    try {
      const linear = fakeLinear({ labels: [], projectId: "lin-website" }, [], [humanComment("c-1"), humanComment("c-2")]);
      const deps = { ctx: harness.ctx, linear: linear.api, companyId, config: config() };
      const session = (id: string) => ({ ...created, agentSession: { ...created.agentSession, id } });
      const taskOf = (id: string) => (harness.getState(sessionKey(id)) as SessionLink).paperclipIssueId!;
      for (const id of ["sess-1", "sess-2", "sess-3"]) {
        await handleAgentSessionEvent(deps, session(id));
        vi.setSystemTime(Date.now() + 1000);
      }
      await harness.ctx.issues.update(taskOf("sess-3"), { status: "done" }, companyId);
      await handleCommentEvent(deps, commentEvent("c-1"));
      expect(await harness.ctx.issues.listComments(taskOf("sess-2"), companyId)).toHaveLength(1);
      await harness.ctx.issues.update(taskOf("sess-2"), { status: "cancelled" }, companyId);
      await harness.ctx.issues.update(taskOf("sess-1"), { status: "done" }, companyId);
      // All closed: the newest closed task gets the comment.
      await handleCommentEvent(deps, commentEvent("c-2"));
      expect(await harness.ctx.issues.listComments(taskOf("sess-3"), companyId)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a task whose session link names another Linear issue", async () => {
    const { deps } = await linkedTask([humanComment()]);
    const link = harness.getState(sessionKey("sess-1")) as SessionLink;
    await harness.ctx.state.set(sessionKey("sess-1"), { ...link, linearIssueId: "lin-issue-other" });
    expect(await handleCommentEvent(deps, commentEvent())).toBe("unlinked");
  });
});

describe("Linear comment import through the webhook", () => {
  const orgId = "linear-org-1";
  const secretRef = { type: "secret_ref", secretId: "secret-1" } as const;
  const pluginConfig = {
    linearOrganizationId: orgId,
    webhookSecret: secretRef,
    linearClientId: "client-1",
    linearClientSecret: { type: "secret_ref", secretId: "secret-2" },
    mode: "act",
    routing: { leads: { delivery: { paperclipProjectId: "proj-delivery", agentId: "agent-delivery" } }, projects: { "lin-website": "delivery" } },
  };
  let harness: ReturnType<typeof createTestHarness>;

  beforeEach(async () => {
    webhookSecrets.clear();
    harness = createTestHarness({ manifest, config: pluginConfig });
    await plugin.definition.setup(harness.ctx);
    await plugin.definition.onConfigChanged?.(pluginConfig, { companyId });
  });

  afterEach(() => vi.restoreAllMocks());

  it("adds a signed comment delivery to the linked task and wakes it", async () => {
    const linear = fakeLinear({ labels: [], projectId: "lin-website" }, [], [humanComment()]);
    await handleAgentSessionEvent({ ctx: harness.ctx, linear: linear.api, companyId, config: config() }, created);
    const taskId = (harness.getState(sessionKey("sess-1")) as SessionLink).paperclipIssueId!;
    const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");

    const now = Date.now();
    const body = { organizationId: orgId, ...commentEvent(), webhookTimestamp: now };
    const rawBody = JSON.stringify(body);
    const secret = `resolved:${String(secretRef)}`;
    const input = {
      endpointKey: "linear",
      headers: { "linear-delivery": "d-c1", "linear-signature": createHmac("sha256", secret).update(rawBody).digest("hex") },
      rawBody,
      parsedBody: body,
      requestId: "req-1",
    };
    expect(await handleLinearWebhook(harness.ctx, input, now, linear.fetch)).toBe("accepted");

    expect(harness.logs.find((l) => l.message === "Handled a Linear comment")?.meta).toMatchObject({ outcome: "imported" });
    expect(await harness.ctx.issues.listComments(taskId, companyId)).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);
  });
});
