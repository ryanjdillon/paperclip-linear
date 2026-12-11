import { describe, expect, it } from "vitest";
import { instanceKey } from "@ryanjdillon/paperclip-shared";
import { reconcileCompany } from "../src/reconcile.js";
import { askCard, chatIssueId, comment, companyId, fakeHermes, issue, now, ownerQuestion, ownerUserId, relayDeps, setupHarness } from "./fakes.js";

const DAY = 24 * 60 * 60_000;

describe("reconcile job", () => {
  it("sends what the events missed, once, and nothing older than the first config", async () => {
    const harness = await setupHarness({
      issues: [ownerQuestion()],
      issueComments: [
        comment("old", chatIssueId, { createdAt: new Date(now - 2 * DAY) }),
        comment("missed", chatIssueId),
        comment("owner", chatIssueId, { authorType: "user", authorAgentId: null, authorUserId: ownerUserId }),
        comment("oq-comment", "issue-oq-1"),
      ],
      issueInteractions: [askCard("card-1", chatIssueId)],
    });
    await harness.ctx.state.set(instanceKey(`matrix-since:${companyId}`), new Date(now - 3 * DAY).toISOString());
    const hermes = fakeHermes();
    const report = await reconcileCompany(relayDeps(harness, hermes.fetch));
    expect(report).toEqual({ comments: 2, cards: 2, resolved: 0, failed: 0 });
    expect(hermes.requests.map((r) => [r.body.type, "commentId" in r.body ? r.body.commentId : "issueId" in r.body ? r.body.issueId : null])).toEqual([
      ["agent_message", "missed"],
      ["card", chatIssueId],
      ["card", "issue-oq-1"],
      ["agent_message", "oq-comment"],
    ]);
    const again = fakeHermes();
    expect(await reconcileCompany(relayDeps(harness, again.fetch))).toEqual({ comments: 0, cards: 0, resolved: 0, failed: 0 });
    expect(again.requests).toEqual([]);
  });

  it("sends nothing from before the first config", async () => {
    const harness = await setupHarness({ issueComments: [comment("before", chatIssueId, { createdAt: new Date(now - 60_000) })] });
    await harness.ctx.state.set(instanceKey(`matrix-since:${companyId}`), new Date(now).toISOString());
    const hermes = fakeHermes();
    await reconcileCompany(relayDeps(harness, hermes.fetch));
    expect(hermes.requests).toEqual([]);
  });

  it("reports open cards on other issues and closed owner questions resolved", async () => {
    const harness = await setupHarness({ issues: [issue("issue-task"), ownerQuestion()], issueInteractions: [askCard("card-1", "issue-task")] });
    const hermes = fakeHermes();
    const deps = relayDeps(harness, hermes.fetch);
    const { syncCards, syncOwnerQuestion } = await import("../src/relay.js");
    await syncCards(deps, "issue-task");
    await syncOwnerQuestion(deps, (await harness.ctx.issues.get("issue-oq-1", companyId))!);
    await harness.ctx.issues.respondInteraction("issue-task", "card-1", { action: "accept", actorUserId: ownerUserId }, companyId);
    harness.seed({ issues: [ownerQuestion("issue-oq-1", { status: "cancelled" })] });
    const report = await reconcileCompany(deps);
    expect(report.resolved).toBe(2);
    expect(hermes.requests.slice(2).map((r) => r.body)).toEqual([
      { type: "card_resolved", issueId: "issue-task", interactionId: "card-1", answer: "accepted" },
      { type: "card_resolved", issueId: "issue-oq-1", interactionId: null, answer: "cancelled" },
    ]);
    expect(harness.getState(instanceKey(`matrix-open-cards:${companyId}`))).toEqual([]);
  });
});
