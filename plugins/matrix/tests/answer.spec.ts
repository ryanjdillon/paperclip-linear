import { describe, expect, it } from "vitest";
import { handleOwnerChatWebhook } from "../src/webhook.js";
import {
  askCard,
  companyId,
  confirmCard,
  delivery,
  fakeHermes,
  issue,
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

async function setup(seed: Parameters<typeof setupHarness>[0] = {}) {
  const harness = await setupHarness({ ...seed, issues: [issue(taskId), ownerQuestion(), ...(seed.issues ?? [])] });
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
    expect(await handleOwnerChatWebhook(harness.ctx, answer({ choice: { index: 1 } }, "d-2"), env, now)).toBe("not_for_owner");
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
