import { describe, expect, it } from "vitest";
import { sentKey, type OutboundSubject } from "../src/state.js";
import { handleOwnerChatWebhook } from "../src/webhook.js";
import {
  askCard,
  companyId,
  confirmCard,
  cosAgentId,
  delivery,
  fakeHermes,
  issue,
  member,
  now,
  ownerQuestion,
  ownerUserId,
  setupHarness,
  webhookEnv,
} from "./fakes.js";

const taskId = "issue-task-1";

function answer(extra: Record<string, unknown>, id = "d-1") {
  return delivery({ type: "answer", issueId: taskId, interactionId: null, choice: null, text: null, matrixEventId: `$${id}`, ...extra }, { id });
}

/** Record a card or an owner question as sent to Hermes; the plugin answers only those. */
async function markSent(harness: Awaited<ReturnType<typeof setupHarness>>, subject: OutboundSubject) {
  await harness.ctx.state.set(sentKey(subject), { at: "x", deliveryId: "x" });
}

async function setup(seed: Parameters<typeof setupHarness>[0] = {}, opts: { sent?: boolean } = {}) {
  const harness = await setupHarness({ ...seed, issues: [issue(taskId), ownerQuestion(), ...(seed.issues ?? [])] });
  if (opts.sent !== false) {
    await markSent(harness, "owner-question:issue-oq-1");
    for (const i of seed.issueInteractions ?? []) await markSent(harness, `card:${i.id}`);
  }
  const hermes = fakeHermes();
  const env = webhookEnv(harness, hermes.fetch);
  const comments = async (issueId = taskId) => harness.ctx.issues.listComments(issueId, companyId);
  const card = async (id: string, issueId = taskId) => (await harness.ctx.issues.listInteractions(issueId, companyId)).find((i) => i.id === id);
  return { harness, hermes, env, comments, card };
}

describe("answers from Matrix", () => {
  it("answers an ask_user_questions card as the owner, comments the label, and reports it resolved", async () => {
    const { harness, hermes, env, comments, card } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    const outcome = await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 2, label: "Bolt" } }), env, now);
    expect(outcome).toBe("answered");
    expect(await card("card-1")).toMatchObject({
      status: "answered",
      resolvedByUserId: ownerUserId,
      result: { answers: [{ questionId: "q1", optionIds: ["opt-b"] }] },
    });
    const [c] = await comments();
    expect(c).toMatchObject({ body: "Owner answer: Bolt", authorUserId: ownerUserId });
    expect(hermes.requests.map((r) => r.body)).toEqual([
      { type: "card_resolved", issueId: taskId, interactionId: "card-1", answer: "Bolt" },
    ]);
  });

  it("takes the label from Paperclip, not from the message", async () => {
    const { harness, env, comments } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 1, label: "Something else" } }), env, now);
    expect((await comments())[0].body).toBe("Owner answer: Acme");
  });

  it("answers with free text when the question allows it", async () => {
    const { harness, env, comments, card } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", text: "Ask both for a quote" }), env, now)).toBe("answered");
    expect((await card("card-1"))?.result).toMatchObject({ answers: [{ questionId: "q1", optionIds: [], otherText: "Ask both for a quote" }] });
    expect((await comments())[0].body).toBe("Owner answer: Ask both for a quote");
  });

  it("accepts a request_confirmation card with option 1", async () => {
    const { harness, hermes, env, comments, card } = await setup({ issueInteractions: [confirmCard("conf-1", taskId)] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-1", choice: { index: 1 } }), env, now)).toBe("answered");
    expect((await card("conf-1"))?.status).toBe("accepted");
    expect((await comments())[0].body).toBe("Owner answer: Send");
    expect(hermes.requests[0].body).toMatchObject({ type: "card_resolved", interactionId: "conf-1", answer: "Send" });
  });

  it("rejects a request_confirmation card with option 2 and keeps the text", async () => {
    const { harness, env, comments, card } = await setup({ issueInteractions: [confirmCard("conf-1", taskId)] });
    await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-1", choice: { index: 2 }, text: "Not this week" }), env, now);
    expect((await card("conf-1"))?.status).toBe("rejected");
    expect((await comments())[0].body).toBe("Owner answer: Hold\n\nNot this week");
  });

  it("answers an owner question with one comment, and reports it resolved", async () => {
    const { harness, hermes, env, comments } = await setup();
    const msg = answer({ issueId: "issue-oq-1", choice: { index: 1 } });
    expect(await handleOwnerChatWebhook(harness.ctx, msg, env, now)).toBe("commented");
    const list = await comments("issue-oq-1");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      body: "Owner answer: Start (recommended): the CoS opens the POC sprint.",
      authorUserId: ownerUserId,
    });
    expect(hermes.requests.map((r) => r.body)).toEqual([
      { type: "card_resolved", issueId: "issue-oq-1", interactionId: null, answer: "Start (recommended): the CoS opens the POC sprint." },
    ]);
  });

  it("wakes the agent that asked the owner question, once for each Matrix event", async () => {
    const { harness, env } = await setup();
    const wakes: Array<{ agentId: string; prompt: string }> = [];
    harness.ctx.agents.invoke = async (agentId, _companyId, opts) => {
      wakes.push({ agentId, prompt: opts.prompt });
      return { runId: "run-1" };
    };
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ issueId: "issue-oq-1", choice: { index: 2 } }), env, now)).toBe("commented");
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ issueId: "issue-oq-1", choice: { index: 2 } }, "d-1b"), env, now)).toBe("commented");
    expect(wakes).toHaveLength(2);
    expect(wakes[0]).toEqual({ agentId: cosAgentId, prompt: expect.stringContaining("issue id issue-oq-1") });
    expect(wakes[0].prompt).not.toContain("Wait");
  });

  it("does not wake an agent for a card answer: the host wakes the asker", async () => {
    const { harness, env } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    let invoked = 0;
    harness.ctx.agents.invoke = async () => {
      invoked++;
      return { runId: "run-1" };
    };
    await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 1 } }), env, now);
    expect(invoked).toBe(0);
  });

  it("writes the missing comment on the retry when the card answer worked and the comment failed", async () => {
    const { harness, hermes, env, comments, card } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    const create = harness.ctx.issues.createComment;
    harness.ctx.issues.createComment = async () => {
      throw new Error("comment write failed");
    };
    const msg = answer({ interactionId: "card-1", choice: { index: 2 } });
    await expect(handleOwnerChatWebhook(harness.ctx, msg, env, now)).rejects.toThrow("comment write failed");
    expect((await card("card-1"))?.status).toBe("answered");
    expect(await comments()).toHaveLength(0);
    harness.ctx.issues.createComment = create;
    expect(await handleOwnerChatWebhook(harness.ctx, msg, env, now)).toBe("answered");
    expect((await comments()).map((c) => c.body)).toEqual(["Owner answer: Bolt"]);
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 2 } }, "d-2"), env, now)).toBe("already_resolved");
    expect(await comments()).toHaveLength(1);
    expect(hermes.requests.filter((r) => r.body.type === "card_resolved")).toHaveLength(1);
  });

  it("refuses a card and an owner question that the plugin did not send", async () => {
    const { harness, env, comments, card } = await setup({ issueInteractions: [askCard("card-1", taskId)] }, { sent: false });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 1 } }), env, now)).toBe("not_found");
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ issueId: "issue-oq-1", choice: { index: 1 } }, "d-2"), env, now)).toBe("not_found");
    expect((await card("card-1"))?.status).toBe("pending");
    expect(await comments()).toHaveLength(0);
    expect(await comments("issue-oq-1")).toHaveLength(0);
  });

  it("writes no answer comment when someone else answered first, and reports the real result", async () => {
    const { harness, hermes, env, comments } = await setup({
      issueInteractions: [askCard("card-1", taskId)],
      accessMembers: [member("user-other")],
    });
    const original = harness.ctx.issues.answerQuestions.bind(harness.ctx.issues);
    harness.ctx.issues.answerQuestions = async (issueId, interactionId, input, cid) => {
      // The other member's answer lands between the plugin's read and its call.
      await original(issueId, interactionId, { answers: [{ questionId: "q1", optionIds: ["opt-a"] }], actorUserId: "user-other" }, cid);
      return original(issueId, interactionId, input, cid);
    };
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 2 } }), env, now)).toBe("already_answered");
    expect(await comments()).toHaveLength(0);
    expect(hermes.requests.map((r) => r.body)).toEqual([
      { type: "card_resolved", issueId: taskId, interactionId: "card-1", answer: "Acme" },
    ]);
  });

  it("writes the missing comment when the card holds this answer and the step record is lost", async () => {
    const answered = askCard("card-1", taskId, {
      status: "answered",
      resolvedByUserId: ownerUserId,
      result: { version: 1, answers: [{ questionId: "q1", optionIds: ["opt-b"] }], summaryMarkdown: "Owner answer: Bolt" },
    });
    const { harness, env, comments } = await setup({ issueInteractions: [answered] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 2 } }), env, now)).toBe("answered");
    expect((await comments()).map((c) => c.body)).toEqual(["Owner answer: Bolt"]);
    // The same tap again, as a new Matrix event, finds the comment and writes nothing.
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 2 } }, "d-3"), env, now)).toBe("already_resolved");
    // Another answer, which the card does not hold, writes nothing.
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 1 } }, "d-2"), env, now)).toBe("already_resolved");
    expect(await comments()).toHaveLength(1);
  });

  it("does not add a reason that a rejected card never took", async () => {
    const rejected = confirmCard("conf-1", taskId, {
      status: "rejected",
      resolvedByUserId: ownerUserId,
      result: { version: 1, outcome: "rejected", reason: "R1" },
    });
    const { harness, env, comments } = await setup({ issueInteractions: [rejected] });
    // The lost step of the event that rejected with R1 is finished once.
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-1", choice: { index: 2 }, text: "R1" }), env, now)).toBe("answered");
    expect((await comments()).map((c) => c.body)).toEqual(["Owner answer: Hold\n\nR1"]);
    // A later reject with another reason is not this card's answer.
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-1", choice: { index: 2 }, text: "R2" }, "d-2"), env, now)).toBe("already_resolved");
    expect(await comments()).toHaveLength(1);
  });

  it("does not repeat the comment of an accepted card, nor match a card without a stored result", async () => {
    const accepted = confirmCard("conf-1", taskId, { status: "accepted", resolvedByUserId: ownerUserId, result: { version: 1, outcome: "accepted" } });
    const bare = confirmCard("conf-2", taskId, { status: "rejected", resolvedByUserId: ownerUserId, result: null });
    const { harness, env, comments } = await setup({ issueInteractions: [accepted, bare] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-1", choice: { index: 1 } }), env, now)).toBe("answered");
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-1", choice: { index: 1 } }, "d-2"), env, now)).toBe("already_resolved");
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "conf-2", choice: { index: 2 }, text: "R2" }, "d-3"), env, now)).toBe("already_resolved");
    expect((await comments()).map((c) => c.body)).toEqual(["Owner answer: Send"]);
  });

  it("refuses an option index the card does not have, and writes nothing", async () => {
    const { harness, env, comments, card } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 3 } }), env, now)).toBe("bad_choice");
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ issueId: "issue-oq-1", choice: { index: 9 } }, "d-2"), env, now)).toBe("bad_choice");
    expect((await card("card-1"))?.status).toBe("pending");
    expect(await comments()).toHaveLength(0);
    expect(await comments("issue-oq-1")).toHaveLength(0);
  });

  it("does not answer a card for an agent, or an issue that is not an owner question", async () => {
    const { harness, env, comments } = await setup({ issueInteractions: [askCard("card-1", taskId, { addresseeAgentId: "agent-x" })] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 1 } }), env, now)).toBe("not_for_owner");
    // The task issue is not an owner question, so the plugin never sent it.
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ choice: { index: 1 } }, "d-2"), env, now)).toBe("not_found");
    expect(await comments()).toHaveLength(0);
  });

  it("writes no comment for a card that was resolved before, and reports it resolved", async () => {
    const { harness, hermes, env, comments } = await setup({
      issueInteractions: [askCard("card-1", taskId, { status: "answered", result: { version: 1, answers: [{ questionId: "q1", optionIds: ["opt-a"] }] } })],
    });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-1", choice: { index: 2 } }), env, now)).toBe("already_resolved");
    expect(await comments()).toHaveLength(0);
    expect(hermes.requests[0].body).toMatchObject({ type: "card_resolved", interactionId: "card-1", answer: "Acme" });
  });

  it("puts the answer to a card with more than one question in a comment only", async () => {
    const two = askCard("card-2", taskId, {
      payload: {
        version: 1,
        questions: [
          { id: "q1", prompt: "One?", selectionMode: "single", options: [] },
          { id: "q2", prompt: "Two?", selectionMode: "single", options: [] },
        ],
      },
    });
    const { harness, env, comments, card } = await setup({ issueInteractions: [two] });
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ interactionId: "card-2", text: "Yes to both" }), env, now)).toBe("commented");
    expect((await card("card-2"))?.status).toBe("pending");
    expect((await comments())[0].body).toBe("Owner answer: Yes to both");
  });
});
