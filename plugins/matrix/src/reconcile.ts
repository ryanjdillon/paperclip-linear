import type { Issue, IssueComment } from "@paperclipai/plugin-sdk";
import { isOwnerQuestion } from "./cards.js";
import { leadForAgent } from "./config.js";
import { dropDecisions, enqueue } from "./queue.js";
import { openCards, relayComment, sendOwnerQuestionResolved, syncCards, syncOwnerQuestion, type RelayDeps } from "./relay.js";
import { sinceKey } from "./state.js";

/**
 * The reconcile job is a backstop: events deliver the messages, and this job
 * sends again what a lost event or a failed send left behind. Each send is
 * idempotent (its sent-state and its delivery id), so a second run sends
 * nothing new.
 */
export const RECONCILE_JOB = "reconcile";

/** The job sends no comment older than this, nor older than the first config. */
export const RECONCILE_WINDOW_MS = 24 * 60 * 60_000;

/** The statuses an open owner question can have; each is one list call. */
export const OPEN_STATUSES: Issue["status"][] = ["backlog", "todo", "in_progress", "in_review", "blocked"];

/** The most issues read in each status. */
export const LIST_LIMIT = 200;

export interface ReconcileReport {
  comments: number;
  cards: number;
  resolved: number;
  failed: number;
}

/** Reconcile one company: chat issues, open owner questions, and open cards. */
export async function reconcileCompany(deps: RelayDeps): Promise<ReconcileReport> {
  const { ctx, companyId, config, now } = deps;
  const report: ReconcileReport = { comments: 0, cards: 0, resolved: 0, failed: 0 };
  const firstConfig = Date.parse(((await ctx.state.get(sinceKey(companyId))) as string | null) ?? "");
  const since = Math.max(Number.isNaN(firstConfig) ? now : firstConfig, now - RECONCILE_WINDOW_MS);
  const count = (outcome: string) => {
    if (outcome === "sent") report.comments++;
    if (outcome === "failed" || outcome === "rejected") report.failed++;
  };
  const addCards = (r: { sent: number; resolved: number; failed: number; queued: number }) => {
    report.cards += r.sent;
    report.resolved += r.resolved;
    report.failed += r.failed;
  };
  const checked = new Set<string>();

  for (const [lead, { chatIssueId }] of Object.entries(config.leads).sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const comment of recentAgentComments(await ctx.issues.listComments(chatIssueId, companyId), since)) {
      count(await relayComment(deps, chatIssueId, comment.id, { lead, comment }));
    }
    addCards(await syncCards(deps, chatIssueId));
    checked.add(chatIssueId);
  }

  for (const status of OPEN_STATUSES) {
    const issues = await ctx.issues.list({ companyId, status, limit: LIST_LIMIT });
    for (const issue of issues) {
      if (checked.has(issue.id) || !isOwnerQuestion(issue, config.ownerUserId)) continue;
      checked.add(issue.id);
      const lead = leadForAgent(config, issue.createdByAgentId);
      if (!lead) continue;
      const outcome = await syncOwnerQuestion(deps, issue);
      if (outcome === "sent") report.cards++;
      if (outcome === "failed" || outcome === "rejected") report.failed++;
      for (const comment of recentAgentComments(await ctx.issues.listComments(issue.id, companyId), since)) {
        count(await relayComment(deps, issue.id, comment.id, { lead, comment }));
      }
      addCards(await syncCards(deps, issue.id));
    }
  }

  // Cards sent earlier whose issue the steps above did not read: a card on
  // a task issue, or an owner question that is closed now.
  for (const card of await openCards(ctx, companyId)) {
    if (checked.has(card.issueId)) continue;
    checked.add(card.issueId);
    if (card.interactionId === null) {
      const issue = await ctx.issues.get(card.issueId, companyId);
      if (!issue) {
        await dropDecisions(deps, card.issueId, null);
        const outcome = await sendOwnerQuestionResolved(deps, card.issueId, "deleted");
        if (outcome === "sent") report.resolved++;
        continue;
      }
      const outcome = await syncOwnerQuestion(deps, issue);
      if (outcome === "sent") report.resolved++;
      if (outcome === "failed" || outcome === "rejected") report.failed++;
    } else {
      addCards(await syncCards(deps, card.issueId));
    }
  }

  // An active queue whose current decision did not reach Hermes sends it again.
  for (const lead of config.queueLeads) await enqueue(deps, lead, []);
  return report;
}

/** Agents' comments created at or after `since`, oldest first. */
function recentAgentComments(comments: IssueComment[], since: number): IssueComment[] {
  return comments
    .filter((c) => c.authorAgentId && !c.authorUserId && !c.deletedAt && new Date(c.createdAt).getTime() >= since)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}
