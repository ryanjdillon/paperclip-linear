import { describe, expect, it, vi } from "vitest";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { SecretCache } from "@ryanjdillon/paperclip-shared";
import type { CardMessage, QueueStateMessage } from "../src/hermes.js";
import { handleInbound, parseInbound, type InboundMessage } from "../src/inbound.js";
import { enqueue, interactionItems, ownerQuestionItem, parseAnswer, readQueue, type DecisionView } from "../src/queue.js";
import { reconcileCompany } from "../src/reconcile.js";
import { syncCards, syncOwnerQuestion, type RelayDeps } from "../src/relay.js";
import { DELIVERY_HEADER } from "../src/signing.js";
import { decisionIntentKey, decisionIntentsKey } from "../src/state.js";
import { handleOwnerChatWebhook } from "../src/webhook.js";
import {
  askCard,
  companyId,
  config,
  confirmCard,
  cosAgentId,
  delivery,
  fakeHermes,
  issue,
  now,
  OWNER_QUESTION_TEXT,
  ownerQuestion,
  ownerUserId,
  relayDeps,
  researchAgentId,
  setupHarness,
} from "./fakes.js";

const taskId = "issue-task-1";

/** A card with two questions, the second one multi-select and with option effects. */
function twoQuestionCard(id: string, issueId: string, extra: Record<string, unknown> = {}): IssueThreadInteraction {
  return askCard(id, issueId, {
    title: "Proposals",
    payload: {
      version: 1,
      questions: [
        {
          id: "q1",
          prompt: "Fund proposal A?",
          selectionMode: "single",
          allowOther: false,
          options: [
            { id: "a-yes", label: "Yes" },
            { id: "a-no", label: "No" },
          ],
        },
        {
          id: "q2",
          prompt: "Which markets for proposal B?",
          selectionMode: "multi",
          options: [
            { id: "b-no", label: "Norway", description: "Start with the home market." },
            { id: "b-se", label: "Sweden (recommended)", description: "The biggest buyer." },
            { id: "b-de", label: "Germany" },
          ],
        },
      ],
    },
    ...extra,
  });
}

async function setup(seed: Parameters<typeof setupHarness>[0] = {}) {
  const harness = await setupHarness({ ...seed, issues: [issue(taskId), ...(seed.issues ?? [])] });
  const hermes = fakeHermes();
  const deps: RelayDeps = { ...relayDeps(harness, hermes.fetch), config: { ...config, queueLeads: ["cos"] } };
  const invoked: string[] = [];
  harness.ctx.agents.invoke = async (agentId) => {
    invoked.push(agentId);
    return { runId: "run-1" };
  };
  const sent = () => hermes.requests.map((r) => r.body);
  const cards = () => sent().filter((m): m is CardMessage => m.type === "card");
  const states = () => sent().filter((m): m is QueueStateMessage => m.type === "queue_state");
  const queue = () => readQueue(deps, "cos");
  let n = 0;
  /** The owner types `text` in the CoS room while the queue is active. */
  const say = async (text: string, decisionId?: string) => {
    const id = decisionId ?? (await queue()).current;
    const parsed = parseInbound({ type: "answer", decisionId: id, issueId: null, interactionId: null, choice: null, text, matrixEventId: `$say-${++n}` });
    if ("problem" in parsed) throw new Error(parsed.problem);
    return handleInbound(deps, parsed.message);
  };
  const command = (type: "queue_pause" | "queue_resume") =>
    handleInbound(deps, { type, lead: "cos", matrixEventId: `$cmd-${++n}` } as InboundMessage);
  const comments = async (issueId: string) => (await harness.ctx.issues.listComments(issueId, companyId)).map((c) => c.body);
  const card = async (id: string, issueId = taskId) => (await harness.ctx.issues.listInteractions(issueId, companyId)).find((i) => i.id === id);
  return { harness, hermes, deps, invoked, sent, cards, states, queue, say, command, comments, card };
}

describe("the decision queue", () => {
  it("starts with the first decision, with the recommended option first, its effect, and short context", async () => {
    const oq = ownerQuestion();
    const { deps, sent } = await setup({ issues: [oq] });
    expect(await syncOwnerQuestion(deps, oq)).toBe("queued");
    expect(sent()).toEqual([
      {
        type: "card",
        lead: "cos",
        issueId: oq.id,
        interactionId: null,
        kind: "owner_question",
        prompt: "Start the POC for the bottom-coat tool?",
        options: [
          { index: 1, label: "Start", effect: "the CoS opens the POC sprint.", recommended: true },
          { index: 2, label: "Wait", effect: "no action until the next review." },
        ],
        multi: false,
        decision: { id: `oq:${oq.id}`, position: 1, total: 1, context: "The bench test passed (PCL-40).", other: true },
      },
      { type: "queue_state", lead: "cos", active: true, decisionId: `oq:${oq.id}`, event: "started", waiting: 1, decided: 0 },
    ]);
  });

  it("orders by deadline, then by age", async () => {
    const late = ownerQuestion("issue-oq-late", { createdAt: new Date(now - 9_000_000) });
    const soon = ownerQuestion("issue-oq-soon", {
      createdAt: new Date(now - 1_000),
      description: OWNER_QUESTION_TEXT.replace("**Deadline:** none", "**Deadline:** 2026-12-20"),
    });
    const { deps, cards, command } = await setup({ issues: [late, soon], issueInteractions: [confirmCard("conf-1", taskId)] });
    await command("queue_pause");
    await enqueue(deps, "cos", [ownerQuestionItem(late), ownerQuestionItem(soon), ...interactionItems(confirmCard("conf-1", taskId))]);
    await command("queue_resume");
    // The deadline first; then the oldest: the owner question (2.5 h old) before the confirmation (10 s old).
    expect(cards().map((c) => c.decision?.id)).toEqual(["oq:issue-oq-soon"]);
    expect((await readQueue(deps, "cos")).items.map((i) => i.id)).toEqual(["oq:issue-oq-soon", "oq:issue-oq-late", "conf:conf-1"]);
  });

  it("answers three decisions in a row with `1`, `1, 3` and free text, then says done", async () => {
    const oq = ownerQuestion();
    const multi = askCard("card-multi", taskId, {
      createdAt: new Date(now + 1_000),
      payload: {
        version: 1,
        questions: [
          {
            id: "q1",
            prompt: "Which suppliers?",
            selectionMode: "multi",
            options: [
              { id: "opt-a", label: "Acme" },
              { id: "opt-b", label: "Bolt" },
              { id: "opt-c", label: "Crate" },
            ],
          },
        ],
      },
    });
    // A card that allows own words through a freeText placeholder option.
    const free = askCard("card-free", taskId, {
      createdAt: new Date(now + 2_000),
      payload: {
        version: 1,
        questions: [
          {
            id: "q1",
            prompt: "Which supplier?",
            selectionMode: "single",
            options: [
              { id: "opt-a", label: "Acme" },
              { id: "opt-b", label: "Bolt" },
              { id: "opt-own", label: "Other", freeText: true },
            ],
          },
        ],
      },
    });
    const { deps, say, cards, states, comments, card, invoked, sent } = await setup({ issues: [oq], issueInteractions: [multi, free] });
    await syncOwnerQuestion(deps, oq);
    await syncCards(deps, taskId);
    expect(cards().map((c) => [c.decision?.id, c.decision?.position, c.decision?.total])).toEqual([[`oq:${oq.id}`, 1, 1]]);

    expect(await say("1")).toBe("decided");
    expect(await comments(oq.id)).toEqual(["Owner answer: Start (recommended): the CoS opens the POC sprint."]);
    expect(invoked).toEqual([cosAgentId]);

    expect(await say("1, 3")).toBe("decided");
    expect((await card("card-multi"))?.result).toMatchObject({ answers: [{ questionId: "q1", optionIds: ["opt-a", "opt-c"] }] });

    expect(cards().at(-1)?.options.map((o) => o.label)).toEqual(["Acme", "Bolt"]);
    expect(cards().at(-1)?.decision?.other).toBe(true);
    expect(await say("Ask both for a quote first")).toBe("decided");
    expect((await card("card-free"))?.result).toMatchObject({ answers: [{ questionId: "q1", optionIds: [], otherText: "Ask both for a quote first" }] });
    expect(await comments(taskId)).toEqual(["Owner answer: Acme, Crate", "Owner answer: Ask both for a quote first"]);

    expect(cards().map((c) => [c.decision?.id, c.decision?.position, c.decision?.total])).toEqual([
      [`oq:${oq.id}`, 1, 1],
      ["ask:card-multi:q1", 2, 3],
      ["ask:card-free:q1", 3, 3],
    ]);
    expect(states().at(-1)).toEqual({ type: "queue_state", lead: "cos", active: false, decisionId: null, event: "done", waiting: 0, decided: 3 });
    expect(sent().filter((m) => m.type === "card_resolved").map((m) => (m as { answer: string }).answer)).toEqual([
      "Start (recommended): the CoS opens the POC sprint.",
      "Acme, Crate",
      "Ask both for a quote first",
    ]);
    expect((await readQueue(deps, "cos")).mode).toBe("idle");
  });

  it("refuses an answer that does not fit, and does not advance", async () => {
    const closed = askCard("card-1", taskId);
    const payload = closed.payload as unknown as { questions: Array<Record<string, unknown>> };
    payload.questions[0].allowOther = false;
    const { deps, say, cards, card } = await setup({ issueInteractions: [closed] });
    await syncCards(deps, taskId);
    expect(await say("3")).toBe("bad_answer");
    expect(await say("1, 2")).toBe("bad_answer");
    expect(await say("maybe later")).toBe("bad_answer");
    expect((await card("card-1"))?.status).toBe("pending");
    expect(cards()).toHaveLength(1);
    expect(await say("2")).toBe("decided");
    expect((await card("card-1"))?.result).toMatchObject({ answers: [{ optionIds: ["opt-b"] }] });
  });

  it("splits a card with two questions and answers it once with both answers", async () => {
    const { deps, harness, say, cards, card, comments, states } = await setup({ issueInteractions: [twoQuestionCard("card-2q", taskId)] });
    const answerQuestions = vi.spyOn(harness.ctx.issues, "answerQuestions");
    await syncCards(deps, taskId);
    expect(await say("2")).toBe("decided");
    expect(answerQuestions).not.toHaveBeenCalled();
    expect((await card("card-2q"))?.status).toBe("pending");
    const second = cards()[1];
    expect(second).toMatchObject({
      prompt: "Which markets for proposal B?",
      multi: true,
      options: [
        { index: 1, label: "Sweden", effect: "The biggest buyer.", recommended: true },
        { index: 2, label: "Norway", effect: "Start with the home market." },
        { index: 3, label: "Germany" },
      ],
      decision: { id: "ask:card-2q:q2", position: 2, total: 2, context: "Question 2 of 2 on one card. Proposals", other: false },
    });
    // A sync while the card waits does not queue its first question again.
    await syncCards(deps, taskId);
    expect((await readQueue(deps, "cos")).items.map((i) => i.id)).toEqual(["ask:card-2q:q2"]);

    expect(await say("1, 2")).toBe("decided");
    expect(answerQuestions).toHaveBeenCalledTimes(1);
    expect((await card("card-2q"))?.result).toMatchObject({
      answers: [
        { questionId: "q1", optionIds: ["a-no"] },
        { questionId: "q2", optionIds: ["b-se", "b-no"] },
      ],
    });
    expect(await comments(taskId)).toEqual([
      "Owner answer:\n\n1. Fund proposal A?: No\n2. Which markets for proposal B?: Sweden (recommended), Norway",
    ]);
    expect(states().at(-1)).toMatchObject({ event: "done", decided: 2, active: false });
  });

  it("pauses, announces new decisions once, and resumes with the same decision", async () => {
    const { deps, harness, say, command, cards, states, hermes } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await syncCards(deps, taskId);
    expect(await command("queue_pause")).toBe("paused");
    expect(states().at(-1)).toEqual({ type: "queue_state", lead: "cos", active: false, decisionId: null, event: "paused", waiting: 1, decided: 0 });
    // A paused room is chat: no answer counts, also not a tap on the decision card.
    expect(await say("1", "ask:card-1:q1")).toBe("not_current");
    const later = confirmCard("conf-1", taskId);
    harness.seed({ issueInteractions: [later] });
    const before = hermes.requests.length;
    await syncCards(deps, taskId);
    await syncCards(deps, taskId);
    expect(hermes.requests.slice(before).map((r) => r.body)).toEqual([
      { type: "queue_state", lead: "cos", active: false, decisionId: null, event: "waiting", waiting: 2, decided: 0 },
    ]);
    expect(cards()).toHaveLength(1);
    expect(await command("queue_resume")).toBe("resumed");
    expect(cards().at(-1)?.decision?.id).toBe("ask:card-1:q1");
    expect(states().at(-1)).toMatchObject({ event: "resumed", active: true, decisionId: "ask:card-1:q1" });
  });

  it("sends the current decision again on `decide`, under a new delivery id", async () => {
    const { deps, command, cards, hermes } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await syncCards(deps, taskId);
    await command("queue_pause");
    await command("queue_resume");
    expect(cards().map((c) => c.decision?.id)).toEqual(["ask:card-1:q1", "ask:card-1:q1"]);
    const ids = hermes.requests.filter((r) => r.body.type === "card").map((r) => r.headers[DELIVERY_HEADER]);
    expect(new Set(ids).size).toBe(2);
  });

  it("says that no decision waits on `decide` with an empty queue", async () => {
    const { command, states } = await setup();
    expect(await command("queue_resume")).toBe("empty");
    expect(states()).toEqual([{ type: "queue_state", lead: "cos", active: false, decisionId: null, event: "empty", waiting: 0, decided: 0 }]);
  });

  it("refuses an answer to a decision that is not the current one", async () => {
    const { deps, say } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await syncCards(deps, taskId);
    expect(await say("1", "ask:card-other:q1")).toBe("not_current");
  });

  it("accepts a confirmation with `1` and refuses own words for it", async () => {
    const { deps, say, card, comments } = await setup({ issueInteractions: [confirmCard("conf-1", taskId)] });
    await syncCards(deps, taskId);
    expect(await say("go ahead")).toBe("bad_answer");
    expect(await say("1")).toBe("decided");
    expect((await card("conf-1"))?.status).toBe("accepted");
    expect(await comments(taskId)).toEqual(["Owner answer: Send"]);
  });

  it("takes a keycap tap on the decision card", async () => {
    const { deps, card } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await syncCards(deps, taskId);
    const parsed = parseInbound({ type: "answer", decisionId: "ask:card-1:q1", issueId: taskId, interactionId: "card-1", choice: { index: 2 }, text: null, matrixEventId: "$tap" });
    if ("problem" in parsed) throw new Error(parsed.problem);
    expect(await handleInbound(deps, parsed.message)).toBe("decided");
    expect((await card("card-1"))?.result).toMatchObject({ answers: [{ optionIds: ["opt-b"] }] });
  });

  it("moves on when the current card is answered in Paperclip", async () => {
    const { deps, harness, cards, states } = await setup({
      issueInteractions: [askCard("card-1", taskId), confirmCard("conf-1", taskId, { createdAt: new Date(now) })],
    });
    await syncCards(deps, taskId);
    expect(cards().map((c) => c.decision?.id)).toEqual(["ask:card-1:q1"]);
    await harness.ctx.issues.answerQuestions(taskId, "card-1", { answers: [{ questionId: "q1", optionIds: ["opt-a"] }], actorUserId: ownerUserId }, companyId);
    await syncCards(deps, taskId);
    expect(cards().map((c) => c.decision?.id)).toEqual(["ask:card-1:q1", "conf:conf-1"]);
    expect(states().filter((s) => s.event === "done")).toEqual([]);
  });

  it("does the later steps only when a retry follows a failed comment", async () => {
    const { deps, harness, card, comments } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await syncCards(deps, taskId);
    const answerQuestions = vi.spyOn(harness.ctx.issues, "answerQuestions");
    const createComment = vi.spyOn(harness.ctx.issues, "createComment").mockRejectedValueOnce(new Error("db down"));
    const message = { type: "answer", decisionId: "ask:card-1:q1", issueId: null, interactionId: null, choice: null, text: "2", matrixEventId: "$retry" };
    const parsed = parseInbound(message);
    if ("problem" in parsed) throw new Error(parsed.problem);
    await expect(handleInbound(deps, parsed.message)).rejects.toThrow("db down");
    expect((await card("card-1"))?.status).toBe("answered");
    expect(await handleInbound(deps, parsed.message)).toBe("decided");
    expect(answerQuestions).toHaveBeenCalledTimes(1);
    expect(createComment).toHaveBeenCalledTimes(2);
    expect(await comments(taskId)).toEqual(["Owner answer: Bolt"]);
  });

  it("does not queue an owner question that has an answer, and keeps other leads on single cards", async () => {
    const answered = ownerQuestion();
    const research = askCard("card-r", taskId, { createdByAgentId: researchAgentId });
    const { deps, harness, sent } = await setup({ issues: [answered], issueInteractions: [research] });
    await harness.ctx.issues.createComment(answered.id, "Owner answer: Wait", companyId, { actorUserId: ownerUserId });
    await syncOwnerQuestion(deps, answered);
    await syncCards(deps, taskId);
    expect(sent()).toEqual([
      expect.objectContaining({ type: "card", lead: "research", interactionId: "card-r" }),
    ]);
    expect((sent()[0] as CardMessage).decision).toBeUndefined();
    expect((await readQueue(deps, "cos")).mode).toBe("idle");
  });

  it("sends an unsent current decision from the reconcile job", async () => {
    const { deps, harness, hermes, cards } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    const failing = fakeHermes([500, 500, 500]);
    await syncCards({ ...deps, hermes: relayDeps(harness, failing.fetch).hermes }, taskId);
    expect((await readQueue(deps, "cos")).currentSent).toBe(false);
    await reconcileCompany(deps);
    expect(cards().map((c) => c.decision?.id)).toEqual(["ask:card-1:q1"]);
    expect(hermes.requests.length).toBeGreaterThan(0);
  });

  it("refuses own words when the question does not allow them (no allowOther, no freeText)", async () => {
    const { deps, say } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    await syncCards(deps, taskId);
    expect(await say("ask both")).toBe("bad_answer");
  });

  it("writes the missing comment when a crash cut off an answer after the card write", async () => {
    const { deps, harness, card, comments, sent } = await setup({
      issueInteractions: [askCard("card-1", taskId), confirmCard("conf-1", taskId, { createdAt: new Date(now) })],
    });
    await syncCards(deps, taskId);
    const set = harness.ctx.state.set.bind(harness.ctx.state);
    // The card write works; the record of the step after it fails.
    const spy = vi.spyOn(harness.ctx.state, "set").mockImplementation(async (key, value) => {
      if (key.stateKey.startsWith("matrix-event-resolved:")) throw new Error("state down");
      return set(key, value);
    });
    const parsed = parseInbound({ type: "answer", decisionId: "ask:card-1:q1", issueId: null, interactionId: null, choice: null, text: "2", matrixEventId: "$crash" });
    if ("problem" in parsed) throw new Error(parsed.problem);
    await expect(handleInbound(deps, parsed.message)).rejects.toThrow("state down");
    spy.mockRestore();
    expect((await card("card-1"))?.status).toBe("answered");
    expect(await comments(taskId)).toEqual([]);
    // The next sync of the card finishes it: one comment, card_resolved, the next decision.
    await syncCards(deps, taskId);
    await syncCards(deps, taskId);
    expect(await comments(taskId)).toEqual(["Owner answer: Bolt"]);
    expect(sent().filter((m) => m.type === "card_resolved")).toEqual([
      { type: "card_resolved", issueId: taskId, interactionId: "card-1", answer: "Bolt" },
    ]);
    expect((await readQueue(deps, "cos")).current).toBe("conf:conf-1");
  });

  it("never reuses a message number after a failure", async () => {
    const { deps, harness, hermes } = await setup({ issueInteractions: [askCard("card-1", taskId)] });
    const set = harness.ctx.state.set.bind(harness.ctx.state);
    // The card goes to Hermes, then the queue state cannot be saved.
    const spy = vi.spyOn(harness.ctx.state, "set").mockImplementation(async (key, value) => {
      if (key.stateKey.startsWith("matrix-queue:")) throw new Error("state down");
      return set(key, value);
    });
    await expect(syncCards(deps, taskId)).rejects.toThrow("state down");
    spy.mockRestore();
    // The queue was not saved, so the next sync starts it again: a new number, so the card goes again.
    await syncCards(deps, taskId);
    const cardsSent = hermes.requests.filter((r) => r.body.type === "card");
    expect(cardsSent).toHaveLength(2);
    expect(new Set(cardsSent.map((r) => r.headers[DELIVERY_HEADER])).size).toBe(2);
  });

  it("refuses `pause` for a lead without a queue", async () => {
    const { deps } = await setup();
    expect(await handleInbound(deps, { type: "queue_pause", lead: "research", matrixEventId: "$p" })).toBe("no_queue");
  });

  it("refuses a bad answer over the webhook with owner-chat refused: bad_answer", async () => {
    const harness = await setupHarness({ issues: [issue(taskId)], issueInteractions: [confirmCard("conf-1", taskId)] });
    const hermes = fakeHermes();
    const deps: RelayDeps = { ...relayDeps(harness, hermes.fetch), config: { ...config, queueLeads: ["cos"] } };
    await syncCards(deps, taskId);
    const env = { secrets: new SecretCache(), relayDeps: async () => deps };
    const body = { type: "answer", decisionId: "conf:conf-1", issueId: null, interactionId: null, choice: null, text: "no idea", matrixEventId: "$w" };
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(body, { id: "d-q1" }), env, now)).toBe("bad_answer");
  });
});

describe("decision intents", () => {
  /** Make the record of the step after the card write fail once: the write works, the steps after it do not run. */
  function failStepRecord(harness: Awaited<ReturnType<typeof setupHarness>>) {
    const set = harness.ctx.state.set.bind(harness.ctx.state);
    return vi.spyOn(harness.ctx.state, "set").mockImplementation(async (key, value) => {
      if (key.stateKey.startsWith("matrix-event-resolved:")) throw new Error("state down");
      return set(key, value);
    });
  }

  /** The harness keeps no actor or result on a confirmation; the host does. Add them. */
  function hostLikeConfirmations(harness: Awaited<ReturnType<typeof setupHarness>>) {
    const respond = harness.ctx.issues.respondInteraction.bind(harness.ctx.issues);
    return vi.spyOn(harness.ctx.issues, "respondInteraction").mockImplementation(async (issueId, interactionId, input, cid) => {
      const result = await respond(issueId, interactionId, input, cid);
      if (result.applied) {
        Object.assign(result.interaction, {
          resolvedByUserId: input.actorUserId,
          result: { version: 1, outcome: input.action === "accept" ? "accepted" : "rejected", reason: input.reason ?? null },
        });
      }
      return result;
    });
  }

  function decisionMessage(decisionId: string, matrixEventId: string, extra: Record<string, unknown> = {}) {
    const parsed = parseInbound({ type: "answer", decisionId, issueId: null, interactionId: null, choice: null, text: "2", matrixEventId, ...extra });
    if ("problem" in parsed) throw new Error(parsed.problem);
    return parsed.message;
  }

  const intent = (harness: Awaited<ReturnType<typeof setupHarness>>, id: string) => harness.ctx.state.get(decisionIntentKey(id));
  const intents = (harness: Awaited<ReturnType<typeof setupHarness>>) => harness.ctx.state.get(decisionIntentsKey(companyId));

  async function setup(interactions: IssueThreadInteraction[]) {
    const harness = await setupHarness({ issues: [issue(taskId)], issueInteractions: interactions });
    const hermes = fakeHermes();
    const deps: RelayDeps = { ...relayDeps(harness, hermes.fetch), config: { ...config, queueLeads: ["cos"] } };
    const comments = async () => (await harness.ctx.issues.listComments(taskId, companyId)).map((c) => c.body);
    return { harness, hermes, deps, comments };
  }

  it("deletes the intent after a successful answer", async () => {
    const { harness, deps } = await setup([askCard("card-1", taskId)]);
    await syncCards(deps, taskId);
    expect(await handleInbound(deps, decisionMessage("ask:card-1:q1", "$ok"))).toBe("decided");
    expect(await intent(harness, "card-1")).toBeNull();
    expect(await intents(harness)).toEqual([]);
  });

  it("finishes a cut-off answer when Hermes sends it again", async () => {
    const { harness, deps, comments } = await setup([askCard("card-1", taskId)]);
    await syncCards(deps, taskId);
    const spy = failStepRecord(harness);
    await expect(handleInbound(deps, decisionMessage("ask:card-1:q1", "$crash"))).rejects.toThrow("state down");
    spy.mockRestore();
    expect(await comments()).toEqual([]);
    // The retry finds the card resolved: the not-found branch finishes the intent.
    expect(await handleInbound(deps, decisionMessage("ask:card-1:q1", "$crash"))).toBe("already_resolved");
    expect(await comments()).toEqual(["Owner answer: Bolt"]);
    expect(await intent(harness, "card-1")).toBeNull();
    // A later sync writes no second comment.
    await syncCards(deps, taskId);
    expect(await comments()).toEqual(["Owner answer: Bolt"]);
  });

  it("saves a confirmation intent with its reason, and recovers it", async () => {
    const { harness, deps, comments } = await setup([confirmCard("conf-1", taskId)]);
    hostLikeConfirmations(harness);
    await syncCards(deps, taskId);
    const spy = failStepRecord(harness);
    const tap = decisionMessage("conf:conf-1", "$reject", { choice: { index: 2 }, text: " too expensive " });
    await expect(handleInbound(deps, tap)).rejects.toThrow("state down");
    spy.mockRestore();
    expect(await intent(harness, "conf-1")).toEqual({
      decisionId: "conf:conf-1",
      issueId: taskId,
      comment: "Owner answer: Hold\n\ntoo expensive",
      action: "reject",
      reason: "too expensive",
    });
    await syncCards(deps, taskId);
    expect(await comments()).toEqual(["Owner answer: Hold\n\ntoo expensive"]);
    expect(await intent(harness, "conf-1")).toBeNull();
  });

  it("writes no comment when the confirmation holds another reject reason", async () => {
    const { harness, deps, comments } = await setup([confirmCard("conf-1", taskId)]);
    const respond = hostLikeConfirmations(harness);
    await syncCards(deps, taskId);
    // The card write fails after the intent is saved; the owner then rejects in Paperclip with another reason.
    respond.mockRejectedValueOnce(new Error("timeout"));
    const tap = decisionMessage("conf:conf-1", "$reject", { choice: { index: 2 }, text: "too expensive" });
    await expect(handleInbound(deps, tap)).rejects.toThrow("timeout");
    expect(await intent(harness, "conf-1")).not.toBeNull();
    await harness.ctx.issues.respondInteraction(taskId, "conf-1", { action: "reject", actorUserId: ownerUserId, reason: "wrong vendor" }, companyId);
    await syncCards(deps, taskId);
    expect(await comments()).toEqual([]);
    expect(await intent(harness, "conf-1")).toBeNull();
  });

  it("writes no comment when the card holds a different answer", async () => {
    const { harness, deps, comments } = await setup([askCard("card-1", taskId)]);
    await syncCards(deps, taskId);
    const answer = vi.spyOn(harness.ctx.issues, "answerQuestions").mockRejectedValueOnce(new Error("timeout"));
    await expect(handleInbound(deps, decisionMessage("ask:card-1:q1", "$fail"))).rejects.toThrow("timeout");
    answer.mockRestore();
    expect(await intent(harness, "card-1")).not.toBeNull();
    await harness.ctx.issues.answerQuestions(
      taskId,
      "card-1",
      { answers: [{ questionId: "q1", optionIds: ["opt-a"] }], summaryMarkdown: "Owner answer: Acme", actorUserId: ownerUserId },
      companyId,
    );
    await syncCards(deps, taskId);
    expect(await comments()).toEqual([]);
    expect(await intent(harness, "card-1")).toBeNull();
  });

  it("drops the intent of a card that is gone from Paperclip", async () => {
    const { harness, deps } = await setup([askCard("card-1", taskId)]);
    await harness.ctx.state.set(decisionIntentKey("card-gone"), { decisionId: "ask:card-gone:q1", issueId: taskId, comment: "x" });
    await harness.ctx.state.set(decisionIntentsKey(companyId), [
      { issueId: taskId, interactionId: "card-gone" },
      { issueId: "issue-other", interactionId: "card-elsewhere" },
    ]);
    await syncCards(deps, taskId);
    expect(await intent(harness, "card-gone")).toBeNull();
    expect(await intents(harness)).toEqual([{ issueId: "issue-other", interactionId: "card-elsewhere" }]);
  });
});

describe("parseAnswer", () => {
  const view: DecisionView = {
    kind: "ask_user_questions",
    prompt: "p",
    context: null,
    options: [
      { index: 1, label: "A", answer: "A" },
      { index: 2, label: "B", answer: "B" },
      { index: 3, label: "C", answer: "C" },
    ],
    multi: true,
    other: true,
  };

  it("reads numbers as options and other text as own words", () => {
    expect(parseAnswer(view, null, " 1 ")?.options.map((o) => o.label)).toEqual(["A"]);
    expect(parseAnswer(view, null, "1,3")?.options.map((o) => o.label)).toEqual(["A", "C"]);
    expect(parseAnswer(view, null, "3, 1, 3")?.options.map((o) => o.label)).toEqual(["C", "A"]);
    expect(parseAnswer(view, null, "1 and 3")).toEqual({ options: [], text: "1 and 3" });
    expect(parseAnswer(view, null, "4")).toBeNull();
    expect(parseAnswer({ ...view, multi: false }, null, "1, 2")).toBeNull();
    expect(parseAnswer({ ...view, other: false }, null, "words")).toBeNull();
    expect(parseAnswer({ ...view, options: [] }, null, "42")).toEqual({ options: [], text: "42" });
  });
});
