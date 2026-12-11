import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instanceKey } from "@ryanjdillon/paperclip-shared";
import { handleCommentEvent, handleIssueEvent, handleRunFinished } from "../src/relay.js";
import { handleOwnerChatWebhook } from "../src/webhook.js";
import {
  askCard,
  chatIssueId,
  comment,
  companyId,
  cosAgentId,
  delivery,
  fakeHermes,
  issue,
  now,
  ownerQuestion,
  ownerUserId,
  relayDeps,
  setupHarness,
  webhookEnv,
} from "./fakes.js";

const pluginActorId = "plugin-install-1";
const commentEvent = (issueId: string, commentId: string, actorType: string, actorId?: string) => ({
  eventId: `ev-${commentId}`,
  eventType: "issue.comment.created" as const,
  occurredAt: new Date(now).toISOString(),
  companyId,
  entityId: issueId,
  entityType: "issue",
  actorType: actorType as never,
  actorId,
  payload: { commentId },
});

describe("agent messages to Hermes", () => {
  it("sends an agent's comment on a chat issue once", async () => {
    const harness = await setupHarness({ issueComments: [comment("c-1", chatIssueId, { body: "The POC is on track." })] });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, "c-1", "agent", cosAgentId))).toBe("sent");
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, "c-1", "agent", cosAgentId))).toBe("already_sent");
    expect(hermes.requests.map((r) => r.body)).toEqual([
      { type: "agent_message", lead: "cos", issueId: chatIssueId, commentId: "c-1", author: "cos", text: "The POC is on track." },
    ]);
    expect(hermes.requests[0].url).toBe("https://hermes.dillonteknisk.no/webhooks/paperclip");
    expect(hermes.requests[0].headers["x-owner-chat-signature"]).toMatch(/^sha256=/);
  });

  it("sends an agent's comment on an owner question to the lead that asked", async () => {
    const harness = await setupHarness({ issues: [ownerQuestion()], issueComments: [comment("c-2", "issue-oq-1")] });
    const hermes = fakeHermes();
    expect(await handleCommentEvent(relayDeps(harness, hermes.fetch), commentEvent("issue-oq-1", "c-2", "agent", cosAgentId))).toBe("sent");
    expect(hermes.requests[0].body).toMatchObject({ type: "agent_message", lead: "cos", issueId: "issue-oq-1" });
  });

  it("does not send comments on other issues, or by the owner", async () => {
    const harness = await setupHarness({
      issues: [issue("issue-task")],
      issueComments: [comment("c-3", "issue-task"), comment("c-4", chatIssueId, { authorType: "user", authorAgentId: null, authorUserId: ownerUserId })],
    });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    expect(await handleCommentEvent(deps, commentEvent("issue-task", "c-3", "agent", cosAgentId))).toBe("not_relayed");
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, "c-4", "user", ownerUserId))).toBe("not_agent");
    expect(hermes.requests).toEqual([]);
  });
});

describe("loop guard", () => {
  it("never sends back the owner's text that the plugin relayed, and learns its own actor id", async () => {
    const harness = await setupHarness();
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    const msg = { type: "owner_message", lead: "cos", matrixEventId: "$e1", text: "Status?" };
    expect(await handleOwnerChatWebhook(harness.ctx, delivery(msg), webhookEnv(harness, hermes.fetch), now)).toBe("relayed");
    const [relayed] = await harness.ctx.issues.listComments(chatIssueId, companyId);
    // The host gives a plugin's comment the actor type `plugin` and the install id, with the owner as author.
    expect(relayed.authorUserId).toBe(ownerUserId);
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, relayed.id, "plugin", pluginActorId))).toBe("own_comment");
    expect(harness.getState(instanceKey("matrix-self-actor-id"))).toBe(pluginActorId);
    expect(harness.logs.some((l) => l.message.includes("answerActorIds") && l.meta?.actorId === pluginActorId)).toBe(true);
    // A later own comment is known by the actor id alone.
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, "unknown-comment", "plugin", pluginActorId))).toBe("own_comment");
    expect(hermes.requests).toEqual([]);
  });

  it("does not relay another plugin's comment, nor a comment with a user author under an agent event", async () => {
    const harness = await setupHarness({
      issueComments: [comment("c-5", chatIssueId, { authorType: "user", authorAgentId: null, authorUserId: ownerUserId })],
    });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, "c-5", "plugin", "plugin-linear"))).toBe("plugin_comment");
    expect(await handleCommentEvent(deps, commentEvent(chatIssueId, "c-5", "agent", cosAgentId))).toBe("skipped");
    expect(hermes.requests).toEqual([]);
  });
});

describe("cards", () => {
  it("sends a new pending card for the owner after an agent comment, once", async () => {
    const harness = await setupHarness({
      issues: [issue("issue-task")],
      issueComments: [comment("c-6", "issue-task")],
      issueInteractions: [askCard("card-1", "issue-task")],
    });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    await handleCommentEvent(deps, commentEvent("issue-task", "c-6", "agent", cosAgentId));
    await handleRunFinished(deps, { ...commentEvent("issue-task", "x", "agent"), eventType: "agent.run.finished", payload: { issueId: "issue-task" } });
    expect(hermes.requests.map((r) => r.body)).toEqual([
      {
        type: "card",
        lead: "cos",
        issueId: "issue-task",
        interactionId: "card-1",
        kind: "ask_user_questions",
        prompt: "Which supplier?",
        options: [
          { index: 1, label: "Acme" },
          { index: 2, label: "Bolt" },
        ],
        multi: false,
      },
    ]);
    expect(harness.getState(instanceKey(`matrix-open-cards:${companyId}`))).toEqual([{ issueId: "issue-task", interactionId: "card-1" }]);
  });

  it("does not send a card for an agent, nor one that is not pending", async () => {
    const harness = await setupHarness({
      issues: [issue("issue-task")],
      issueInteractions: [askCard("card-a", "issue-task", { addresseeAgentId: "agent-x" }), askCard("card-b", "issue-task", { status: "answered" })],
    });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    expect(await handleRunFinished(deps, { ...commentEvent("issue-task", "x", "agent"), eventType: "agent.run.finished", payload: { issueId: "issue-task" } }))
      .toEqual({ sent: 0, resolved: 0, failed: 0, queued: 0 });
    expect(hermes.requests).toEqual([]);
  });

  it("ignores a finished run without an issue id", async () => {
    const harness = await setupHarness();
    const deps = relayDeps(harness, fakeHermes().fetch);
    expect(await handleRunFinished(deps, { ...commentEvent("x", "x", "agent"), eventType: "agent.run.finished", payload: { runId: "r-1" } })).toBe("ignored");
  });

  it("reports a sent card resolved in Paperclip once", async () => {
    const harness = await setupHarness({ issues: [issue("issue-task")], issueInteractions: [askCard("card-1", "issue-task")] });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    const run = { ...commentEvent("issue-task", "x", "agent"), eventType: "agent.run.finished" as const, payload: { issueId: "issue-task" } };
    await handleRunFinished(deps, run);
    await harness.ctx.issues.respondInteraction("issue-task", "card-1", { action: "reject", actorUserId: ownerUserId }, companyId);
    await handleRunFinished(deps, run);
    await handleRunFinished(deps, run);
    expect(hermes.requests.map((r) => r.body.type)).toEqual(["card", "card_resolved"]);
    expect(harness.getState(instanceKey(`matrix-open-cards:${companyId}`))).toEqual([]);
  });

  it("sends an owner question as a card with its options, and reports it resolved when it is done", async () => {
    const harness = await setupHarness({ issues: [ownerQuestion()] });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    const event = { ...commentEvent("issue-oq-1", "x", "agent"), eventType: "issue.created" as const, payload: {} };
    expect(await handleIssueEvent(deps, event)).toBe("sent");
    expect(await handleIssueEvent(deps, { ...event, eventType: "issue.updated" })).toBe("already_sent");
    harness.seed({ issues: [ownerQuestion("issue-oq-1", { status: "done" })] });
    expect(await handleIssueEvent(deps, { ...event, eventType: "issue.updated" })).toBe("sent");
    expect(hermes.requests.map((r) => r.body)).toEqual([
      {
        type: "card",
        lead: "cos",
        issueId: "issue-oq-1",
        interactionId: null,
        kind: "owner_question",
        prompt: "Start the POC for the bottom-coat tool?",
        options: [
          { index: 1, label: "Start (recommended): the CoS opens the POC sprint." },
          { index: 2, label: "Wait: no action until the next review." },
        ],
        multi: false,
      },
      { type: "card_resolved", issueId: "issue-oq-1", interactionId: null, answer: "done" },
    ]);
  });

  it("does not send an issue that is not an owner question", async () => {
    const harness = await setupHarness({ issues: [ownerQuestion("issue-oq-2", { description: "Please decide." })] });
    const hermes = fakeHermes();
    const event = { ...commentEvent("issue-oq-2", "x", "agent"), eventType: "issue.created" as const, payload: {} };
    expect(await handleIssueEvent(relayDeps(harness, hermes.fetch), event)).toBe("not_owner_question");
    expect(hermes.requests).toEqual([]);
  });
});

describe("events through the worker", () => {
  beforeEach(() => vi.stubGlobal("fetch", fakeHermes().fetch));
  afterEach(() => vi.unstubAllGlobals());

  it("subscribes to comment, run and issue events and sends through the host's fetch", async () => {
    const hermes = fakeHermes();
    vi.stubGlobal("fetch", hermes.fetch);
    const harness = await setupHarness({ issueComments: [comment("c-7", chatIssueId)] });
    await harness.emit("issue.comment.created", { commentId: "c-7" }, { companyId, entityId: chatIssueId, actorType: "agent", actorId: cosAgentId });
    expect(hermes.requests.map((r) => r.body.type)).toEqual(["agent_message"]);
  });
});
