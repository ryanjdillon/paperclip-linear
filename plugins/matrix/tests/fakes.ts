import { createHmac } from "node:crypto";
import type { Issue, IssueComment, PluginAccessMember } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { SecretCache } from "@ryanjdillon/paperclip-shared";
import type { MatrixConfig } from "../src/config.js";
import { HermesClient, type Fetch, type OutboundMessage } from "../src/hermes.js";
import manifest from "../src/manifest.js";
import type { RelayDeps } from "../src/relay.js";
import { DELIVERY_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../src/signing.js";
import plugin, { secrets } from "../src/worker.js";

export const companyId = "company-1";
export const ownerUserId = "user-owner";
export const cosAgentId = "agent-cos";
export const researchAgentId = "agent-research";
export const chatIssueId = "issue-chat-cos";
export const now = 1_765_400_000_000;

/** The test harness resolves a secret ref to `resolved:<ref>`. */
export const harnessSecret = `resolved:${String({})}`;

export const rawConfig = {
  ownerUserId,
  leads: {
    cos: { agentId: cosAgentId, chatIssueId },
    research: { agentId: researchAgentId, chatIssueId: "issue-chat-research" },
  },
  inboundSecret: { type: "secret_ref", secretId: "11111111-1111-1111-1111-111111111111" },
  outboundSecret: { type: "secret_ref", secretId: "22222222-2222-2222-2222-222222222222" },
  // The tap tests run without the decision queue; queue.spec.ts turns it on.
  queueLeads: [] as string[],
};

export const config: MatrixConfig = {
  ...rawConfig,
  hermesUrl: "https://hermes.dillonteknisk.no/webhooks/paperclip",
} as MatrixConfig;

export function member(principalId: string, membershipRole = "owner"): PluginAccessMember {
  return {
    id: `m-${principalId}`,
    companyId,
    principalType: "user",
    principalId,
    status: "active",
    membershipRole,
    grants: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as PluginAccessMember;
}

export function issue(id: string, extra: Partial<Issue> = {}): Issue {
  const at = new Date(now - 60_000);
  return {
    id,
    companyId,
    projectId: null,
    goalId: null,
    parentId: null,
    title: `Issue ${id}`,
    description: null,
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: cosAgentId,
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: ownerUserId,
    identifier: "PCL-1",
    originKind: "manual",
    originId: null,
    hiddenAt: null,
    createdAt: at,
    updatedAt: at,
    ...extra,
  } as Issue;
}

export const OWNER_QUESTION_TEXT = `From: Improvement PCL-12

**Question:** Start the POC for the bottom-coat tool?

**Options:**

1. Start (recommended): the CoS opens the POC sprint.
2. Wait: no action until the next review.

**Context:** The bench test passed (PCL-40).

**Deadline:** none

**Answer:** comment on the Linear issue with the option number or your own words.`;

/** An owner question by the CoS, in the owner-approval format. */
export function ownerQuestion(id = "issue-oq-1", extra: Partial<Issue> = {}): Issue {
  return issue(id, {
    title: "Owner decision: start POC",
    description: OWNER_QUESTION_TEXT,
    status: "in_review",
    assigneeAgentId: null,
    assigneeUserId: ownerUserId,
    createdByAgentId: cosAgentId,
    createdByUserId: null,
    ...extra,
  });
}

export function comment(id: string, issueId: string, extra: Partial<IssueComment> = {}): IssueComment {
  const at = new Date(now - 30_000);
  return {
    id,
    companyId,
    issueId,
    authorType: "agent",
    authorAgentId: cosAgentId,
    authorUserId: null,
    body: `Comment ${id}`,
    presentation: null,
    metadata: null,
    createdAt: at,
    updatedAt: at,
    ...extra,
  } as IssueComment;
}

/** A pending one-question card by the CoS, for any person. */
export function askCard(id: string, issueId: string, extra: Record<string, unknown> = {}): IssueThreadInteraction {
  return {
    id,
    companyId,
    issueId,
    kind: "ask_user_questions",
    status: "pending",
    createdByAgentId: cosAgentId,
    addresseeUserId: null,
    addresseeAgentId: null,
    title: null,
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
          ],
        },
      ],
    },
    result: null,
    createdAt: new Date(now - 10_000),
    updatedAt: new Date(now - 10_000),
    ...extra,
  } as unknown as IssueThreadInteraction;
}

export function confirmCard(id: string, issueId: string, extra: Record<string, unknown> = {}): IssueThreadInteraction {
  return {
    id,
    companyId,
    issueId,
    kind: "request_confirmation",
    status: "pending",
    createdByAgentId: cosAgentId,
    addresseeUserId: ownerUserId,
    addresseeAgentId: null,
    title: null,
    payload: { version: 1, prompt: "Send the quote request?", acceptLabel: "Send", rejectLabel: "Hold" },
    result: null,
    createdAt: new Date(now - 10_000),
    updatedAt: new Date(now - 10_000),
    ...extra,
  } as unknown as IssueThreadInteraction;
}

/** One request that the fake Hermes got. */
export interface HermesRequest {
  url: string;
  headers: Record<string, string>;
  body: OutboundMessage;
  rawBody: string;
}

/**
 * A fake Hermes. `responses` gives the status of each request in turn (a
 * number), or an error to throw; past its end every request gets 200.
 */
export function fakeHermes(responses: Array<number | Error> = []) {
  const requests: HermesRequest[] = [];
  const queue = [...responses];
  const fetch: Fetch = async (url, init) => {
    const rawBody = String(init.body);
    requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(rawBody), rawBody });
    const next = queue.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify({ ok: next < 300 }), { status: next });
  };
  return { fetch, requests };
}

/** The relay deps for a harness, with a fake Hermes and no wait between retries. */
export function relayDeps(harness: ReturnType<typeof createTestHarness>, fetch: Fetch, at = now): RelayDeps {
  const hermes = new HermesClient(fetch, config.hermesUrl, async () => "outbound-secret", { now: () => at, sleep: async () => {} });
  return { ctx: harness.ctx, companyId, config, hermes, now: at };
}

/** A harness with the plugin set up and configured for `companyId`. */
export async function setupHarness(seed: Parameters<ReturnType<typeof createTestHarness>["seed"]>[0] = {}) {
  secrets.clear();
  const harness = createTestHarness({ manifest, config: rawConfig });
  harness.seed({
    ...seed,
    issues: [issue(chatIssueId), issue("issue-chat-research", { assigneeAgentId: researchAgentId }), ...(seed.issues ?? [])],
    accessMembers: [member(ownerUserId), ...(seed.accessMembers ?? [])],
  });
  await plugin.definition.setup(harness.ctx);
  await plugin.definition.onConfigChanged?.(rawConfig, { companyId } as never);
  return harness;
}

/** A signed owner-chat delivery, as Hermes sends it. */
export function delivery(
  body: Record<string, unknown>,
  opts: { id?: string; secret?: string; timestampMs?: number; endpointKey?: string } = {},
) {
  const rawBody = JSON.stringify(body);
  const timestamp = String(Math.floor((opts.timestampMs ?? now) / 1000));
  const hex = createHmac("sha256", opts.secret ?? harnessSecret).update(`${timestamp}.${rawBody}`).digest("hex");
  return {
    endpointKey: opts.endpointKey ?? "owner-chat",
    headers: {
      [TIMESTAMP_HEADER]: timestamp,
      [DELIVERY_HEADER]: opts.id ?? "d-1",
      [SIGNATURE_HEADER]: `sha256=${hex}`,
    },
    rawBody,
    parsedBody: body,
    requestId: "req-1",
  };
}

/** The webhook env of the tests: a fresh secret cache and a fake Hermes. */
export function webhookEnv(harness: ReturnType<typeof createTestHarness>, fetch: Fetch, cache = new SecretCache()) {
  return { secrets: cache, relayDeps: async (_companyId: string, _config: MatrixConfig, at: number) => relayDeps(harness, fetch, at) };
}

export { manifest };
