// ctx.issues.answerQuestions comes from the plugin SDK patch
// (patches/@paperclipai__plugin-sdk@2026.1117.0.patch, DIL-1149). The host
// side is patches/paperclip-image/0001-plugin-answer-questions.patch.
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { definePlugin, startWorkerRpcHost, type PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginAccessMember } from "@paperclipai/plugin-sdk";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import manifest from "../src/manifest.js";
import { companyId, ownerIssue } from "./fakes.js";

const answers = [{ questionId: "q1", optionIds: ["yes"] }];

describe("ctx.issues.answerQuestions on the wire", () => {
  it("sends issues.answerQuestions with the params the host handler reads", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value as string);
    const send = (message: unknown) => stdin.write(`${JSON.stringify(message)}\n`);

    let ctx: PluginContext | undefined;
    const plugin = definePlugin({ async setup(c) { ctx = c; } });
    const host = startWorkerRpcHost({ plugin, stdin, stdout });
    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { manifest, config: {} } });
      expect(await next()).toMatchObject({ id: 1, result: expect.anything() });

      const call = ctx!.issues.answerQuestions(
        "issue-1",
        "interaction-1",
        { answers, summaryMarkdown: "Yes, ship it.", actorUserId: "user-owner" },
        companyId,
      );
      const request = await next();
      expect(request).toMatchObject({
        jsonrpc: "2.0",
        method: "issues.answerQuestions",
        params: {
          issueId: "issue-1",
          interactionId: "interaction-1",
          companyId,
          answers,
          summaryMarkdown: "Yes, ship it.",
          actorUserId: "user-owner",
        },
      });
      const interaction = { id: "interaction-1", status: "answered" };
      send({ jsonrpc: "2.0", id: request.id, result: { interaction, applied: true } });
      await expect(call).resolves.toEqual({ interaction, applied: true });
    } finally {
      host.stop();
    }
  });
});

describe("ctx.issues.answerQuestions in the test harness", () => {
  const member = (principalId: string, membershipRole: string): PluginAccessMember => ({
    id: `m-${principalId}`,
    companyId,
    principalType: "user",
    principalId,
    status: "active",
    membershipRole,
    grants: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const card = (id: string, extra: Partial<IssueThreadInteraction> = {}) => ({
    id,
    companyId,
    issueId: "pc-1",
    kind: "ask_user_questions",
    status: "pending",
    payload: { version: 1, questions: [{ id: "q1", prompt: "Ship it?", selectionMode: "single", options: [] }] },
    ...extra,
  }) as unknown as IssueThreadInteraction;

  function setup(capabilities: string[]) {
    const harness = createTestHarness({ manifest, capabilities: capabilities as never });
    harness.seed({
      issues: [ownerIssue("pc-1")],
      issueInteractions: [card("card-1"), card("card-2", { status: "answered" }), card("confirm-1", { kind: "request_confirmation" })],
      accessMembers: [member("user-owner", "owner"), member("user-viewer", "viewer")],
    });
    return harness;
  }

  it("needs issue.interactions.respond", async () => {
    const harness = setup(["issue.interactions.read"]);
    await expect(harness.ctx.issues.answerQuestions("pc-1", "card-1", { answers, actorUserId: "user-owner" }, companyId))
      .rejects.toThrow("issue.interactions.respond");
  });

  it("answers a pending card for an active member, and replays as not applied", async () => {
    const harness = setup(["issue.interactions.respond"]);
    const answer = () => harness.ctx.issues.answerQuestions("pc-1", "card-1", { answers, actorUserId: "user-owner" }, companyId);
    const first = await answer();
    expect(first).toMatchObject({ applied: true, interaction: { id: "card-1", status: "answered" } });
    const replay = await answer();
    expect(replay).toMatchObject({ applied: false, interaction: { id: "card-1", status: "answered" } });
    const answeredBefore = await harness.ctx.issues.answerQuestions("pc-1", "card-2", { answers, actorUserId: "user-owner" }, companyId);
    expect(answeredBefore.applied).toBe(false);
  });

  // No addressee test here: the SDK test harness does not model the
  // resolver-audience (addressee) policy. The host enforces it inside the
  // answerQuestions service; the upstream database tests cover the host side
  // (docs/paperclip-patches.md).

  it("refuses a viewer, a missing actor, and other kinds", async () => {
    const harness = setup(["issue.interactions.respond"]);
    const answer = (id: string, actorUserId?: string) =>
      harness.ctx.issues.answerQuestions("pc-1", id, { answers, actorUserId }, companyId);
    await expect(answer("card-1")).rejects.toThrow("actorUserId is required");
    await expect(answer("card-1", "user-viewer")).rejects.toThrow("viewer");
    await expect(answer("confirm-1", "user-owner")).rejects.toThrow("cannot be answered");
  });
});
