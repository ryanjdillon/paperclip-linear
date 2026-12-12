import { beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { Issue } from "@paperclipai/plugin-sdk";
import { parseConfig, type LinearConfig } from "../src/config.js";
import { ORIGIN_KIND } from "../src/intake.js";
import manifest from "../src/manifest.js";
import { MIRROR_CREATE_LIMIT, reconcileMirrors, syncMirror } from "../src/mirror.js";
import { AppTokenSource, LinearApi } from "../src/linear/api.js";
import { clearMirrorCaches, ownerIndexKey, ownerMirrorKey, type MirrorRecord } from "../src/mirror-state.js";
import { ownerIssueUuid } from "../src/owner-rule.js";
import { ANCESTOR_WAIT_MS, isTeamItem, teamIssueUuid, teamKeys } from "../src/team-rule.js";
import { handleOwnerEvent, tokenSources } from "../src/worker.js";
import { companyId, config, fakeLinear, ownerIssue } from "./fakes.js";

const label = (name: string) => ({ id: `pl-${name}`, companyId, name, color: "#000", createdAt: new Date(), updatedAt: new Date() });

/** A Paperclip issue an agent created, unassigned, with a `linear:BRY` label. */
function teamIssue(id: string, extra: Partial<Issue> = {}): Issue {
  return ownerIssue(id, {
    title: "Add an ML-DSA hybrid host key",
    description: "OpenSSH 10.1 supports it.",
    identifier: "PCL-400",
    assigneeUserId: null,
    labels: [label("linear:BRY")],
    ...extra,
  });
}

const teams = { BRY: { teamId: "team-bry", labelName: "owner-question" } };
const teamConfig = (mode: LinearConfig["mode"] = "act") => config(mode, { mirrorTeams: teams, paperclipUrl: "https://paperclip.example" });

describe("team item eligibility", () => {
  it("takes an open, unassigned agent issue with a linear:<TEAM> label", () => {
    expect(isTeamItem(teamIssue("pc-1"))).toBe(true);
    expect(teamKeys(teamIssue("pc-1", { labels: [label(" Linear:bry "), label("linear:BRY"), label("other")] }))).toEqual(["BRY"]);
  });

  it("skips closed, assigned, hidden, intake, unlabelled, and owner-created issues", () => {
    expect(isTeamItem(teamIssue("pc-1", { status: "done" }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { assigneeAgentId: "agent-ra" }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { assigneeUserId: "user-owner" }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { hiddenAt: new Date() }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { originKind: ORIGIN_KIND }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { labels: [label("other")] }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { labels: undefined }))).toBe(false);
    expect(isTeamItem(teamIssue("pc-1", { createdByAgentId: null, createdByUserId: "user-owner" }))).toBe(false);
  });

  it("uses its own Linear id seed", () => {
    expect(teamIssueUuid(companyId, "pc-1")).not.toBe(ownerIssueUuid(companyId, "pc-1"));
    expect(teamIssueUuid(companyId, "pc-1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("mirrorTeams config", () => {
  const required = {
    linearOrganizationId: "org-1",
    webhookSecret: { type: "secret_ref", secretId: "s1" },
    linearClientId: "client-1",
    linearClientSecret: { type: "secret_ref", secretId: "s2" },
  };

  it("is off when absent or empty", () => {
    for (const raw of [required, { ...required, mirrorTeams: {} }]) {
      const result = parseConfig(raw);
      expect("config" in result && "mirrorTeams" in result.config).toBe(false);
    }
  });

  it("takes team keys in upper case, with a team id and an optional label", () => {
    const result = parseConfig({ ...required, mirrorTeams: { bry: { teamId: " team-bry ", labelName: "agent" }, BUS: { teamId: "team-bus" } } });
    expect(result).toEqual({
      config: expect.objectContaining({ mirrorTeams: { BRY: { teamId: "team-bry", labelName: "agent" }, BUS: { teamId: "team-bus" } } }),
    });
  });

  it("reports what is missing or wrong", () => {
    expect(
      parseConfig({
        ...required,
        mirrorTeams: { "b-r": { teamId: "t" }, BRY: { labelId: "l", labelName: "n", color: "red" }, bry: { teamId: "t" }, DIL: "team" },
      }),
    ).toEqual({
      problems: [
        "mirrorTeams key b-r must be letters and digits, starting with a letter",
        "mirrorTeams.BRY.color is not a known field",
        "mirrorTeams.BRY.teamId is required",
        "mirrorTeams.BRY needs labelId or labelName, not both",
        "mirrorTeams has BRY more than once",
        "mirrorTeams.DIL must be an object",
      ],
    });
    expect(parseConfig({ ...required, mirrorTeams: ["BRY"] })).toEqual({ problems: ["mirrorTeams must be an object"] });
  });
});

describe("team rule", () => {
  let harness: ReturnType<typeof createTestHarness>;
  let linear: ReturnType<typeof fakeLinear>;
  let deps: { ctx: typeof harness.ctx; linear: typeof linear.api; companyId: string; config: LinearConfig };

  beforeEach(() => {
    clearMirrorCaches();
    harness = createTestHarness({ manifest });
    linear = fakeLinear({ labels: [], projectId: null });
    deps = { ctx: harness.ctx, linear: linear.api, companyId, config: teamConfig() };
  });

  async function seeded(...issues: Issue[]) {
    harness.seed({ issues });
    return (await harness.ctx.issues.get(issues.at(-1)!.id, companyId))!;
  }

  it("creates one Linear issue in the labelled team, with no assignee", async () => {
    const issue = await seeded(teamIssue("pc-1"));
    expect(await syncMirror(deps, issue)).toBe("created");
    expect(linear.createInputs).toEqual([
      {
        id: teamIssueUuid(companyId, "pc-1"),
        teamId: "team-bry",
        title: "Add an ML-DSA hybrid host key [PCL-400]",
        description: "OpenSSH 10.1 supports it.\n\n---\n\nFrom Paperclip: [PCL-400](https://paperclip.example/issues/pc-1). A comment here goes to the Paperclip issue.",
        labelIds: ["label-workspace"],
      },
    ]);
    const record = harness.getState(ownerMirrorKey("pc-1")) as MirrorRecord;
    expect(record).toMatchObject({ rule: "team", teamId: "team-bry", status: "linked" });
  });

  it("creates nothing more when it runs again", async () => {
    const issue = await seeded(teamIssue("pc-1"));
    await syncMirror(deps, issue);
    expect(await syncMirror(deps, issue)).toBe("unchanged");
    await reconcileMirrors(deps, Date.now());
    expect(linear.createInputs).toHaveLength(1);
  });

  it("logs and skips a team that is not in mirrorTeams", async () => {
    const issue = await seeded(teamIssue("pc-1", { labels: [label("linear:DIL")] }));
    expect(await syncMirror(deps, issue)).toBe("not_owner_item");
    expect(linear.createInputs).toEqual([]);
    expect(harness.getState(ownerMirrorKey("pc-1"))).toBeUndefined();
    expect(harness.logs.some((l) => l.level === "warn" && l.message.includes("not in mirrorTeams"))).toBe(true);
  });

  it("skips an issue with two team labels", async () => {
    const issue = await seeded(teamIssue("pc-1", { labels: [label("linear:BRY"), label("linear:BUS")] }));
    expect(await syncMirror(deps, issue)).toBe("not_owner_item");
    expect(linear.createInputs).toEqual([]);
  });

  it("creates nothing for an issue that a person created", async () => {
    const issue = await seeded(teamIssue("pc-1", { createdByAgentId: null, createdByUserId: "user-owner" }));
    expect(await syncMirror(deps, issue)).toBe("not_owner_item");
    expect(await reconcileMirrors(deps, Date.now())).toMatchObject({ listed: 0, created: 0 });
    expect(linear.createInputs).toEqual([]);
  });

  it("creates a sub-issue under the Linear issue of a task from Linear", async () => {
    const watch = ownerIssue("pc-watch", { assigneeUserId: null, assigneeAgentId: "agent-ra", originKind: ORIGIN_KIND, originId: "lin-bus-32" });
    const step = ownerIssue("pc-step", { assigneeUserId: null, assigneeAgentId: "agent-ra", parentId: "pc-watch" });
    const issue = await seeded(watch, step, teamIssue("pc-1", { parentId: "pc-step" }));
    expect(await syncMirror(deps, issue)).toBe("created");
    expect(linear.createInputs[0]).toMatchObject({ parentId: "lin-bus-32", teamId: "team-bry" });
  });

  it("creates a sub-issue under an ancestor that is mirrored already", async () => {
    const parent = await seeded(teamIssue("pc-parent"));
    await syncMirror(deps, parent);
    const child = await seeded(teamIssue("pc-child", { parentId: "pc-parent" }));
    expect(await syncMirror(deps, child)).toBe("created");
    expect(linear.createInputs[1]).toMatchObject({ parentId: teamIssueUuid(companyId, "pc-parent") });
  });

  it("creates a top-level issue when no ancestor came from Linear", async () => {
    const parent = ownerIssue("pc-parent", { assigneeUserId: null, assigneeAgentId: "agent-ra" });
    const issue = await seeded(parent, teamIssue("pc-1", { parentId: "pc-parent" }));
    await syncMirror(deps, issue);
    expect(linear.createInputs[0]).not.toHaveProperty("parentId");
  });

  it("keeps the rule of a record when the issue later matches another rule", async () => {
    const issue = await seeded(teamIssue("pc-1"));
    await syncMirror(deps, issue);
    const both = { ...deps, config: config("act", { mirrorTeams: teams, ownerQueue: { teamId: "team-1", assigneeLinearUserId: "lin-owner", paperclipUserId: "user-owner" } }) };
    const toOwner = await harness.ctx.issues.update("pc-1", { assigneeUserId: "user-owner" }, companyId);
    expect(await syncMirror(both, toOwner)).toBe("unchanged");
    expect(linear.createInputs).toHaveLength(1);
    expect(linear.createdComments).toEqual([]);
  });

  it("closes the Linear issue in its own team when the Paperclip issue is done", async () => {
    const issue = await seeded(teamIssue("pc-1"));
    await syncMirror(deps, issue);
    const done = await harness.ctx.issues.update("pc-1", { status: "done" }, companyId);
    expect(await syncMirror(deps, done)).toBe("closed_in_linear");
    expect(linear.stateMoves).toEqual([{ id: teamIssueUuid(companyId, "pc-1"), stateId: "st-completed" }]);
  });

  it("writes nothing in observe mode", async () => {
    const issue = await seeded(teamIssue("pc-1"));
    expect(await syncMirror({ ...deps, config: teamConfig("observe") }, issue)).toBe("observed");
    expect(linear.createInputs).toEqual([]);
    expect(harness.getState(ownerMirrorKey("pc-1"))).toBeUndefined();
  });
});

describe("team rule through the worker", () => {
  it("creates the Linear issue for an issue event when only mirrorTeams is set", async () => {
    clearMirrorCaches();
    tokenSources.clear();
    const raw = {
      linearOrganizationId: "org-1",
      webhookSecret: { type: "secret_ref", secretId: "s1" },
      linearClientId: "client-team",
      linearClientSecret: { type: "secret_ref", secretId: "s2" },
      mode: "act",
      mirrorTeams: { BRY: { teamId: "team-bry" } },
    };
    const harness = createTestHarness({ manifest, config: raw });
    harness.seed({ issues: [teamIssue("pc-1")] });
    const linear = fakeLinear({ labels: [], projectId: null });
    const event = { eventId: "e-1", eventType: "issue.created", occurredAt: "2026-12-11T08:00:00Z", companyId, entityId: "pc-1", payload: {} } as const;
    await handleOwnerEvent(harness.ctx, event, linear.fetch);
    expect(linear.createInputs).toEqual([expect.objectContaining({ teamId: "team-bry" })]);
  });
});

describe("team rule retries", () => {
  it("creates a pending issue in the team of its first try after a relabel", async () => {
    clearMirrorCaches();
    const harness = createTestHarness({ manifest });
    const linear = fakeLinear({ labels: [], projectId: null });
    const both = { BRY: { teamId: "team-bry", labelId: "label-bry" }, BUS: { teamId: "team-bus", labelId: "label-bus" } };
    const deps = { ctx: harness.ctx, linear: linear.api, companyId, config: config("act", { mirrorTeams: both }) };
    harness.seed({ issues: [teamIssue("pc-1")] });
    // The first try fails: Linear stores nothing.
    const failing = { ...deps, linear: { ...linear.api, createIssue: async () => Promise.reject(new Error("boom")), issueRefs: linear.api.issueRefs.bind(linear.api) } as unknown as typeof linear.api };
    expect(await syncMirror(failing, (await harness.ctx.issues.get("pc-1", companyId))!)).toBe("failed");
    const relabelled = { ...(await harness.ctx.issues.get("pc-1", companyId))!, labels: [label("linear:BUS")] };
    expect(await syncMirror(deps, relabelled)).toBe("linked");
    expect(linear.createInputs).toEqual([expect.objectContaining({ teamId: "team-bry" })]);
    expect(linear.createInputs[0]).not.toHaveProperty("labelIds");
    expect(harness.logs.some((l) => l.message.includes("points at another team"))).toBe(true);
  });
});

describe("team rule parent order", () => {
  let harness: ReturnType<typeof createTestHarness>;
  let linear: ReturnType<typeof fakeLinear>;
  let deps: { ctx: typeof harness.ctx; linear: typeof linear.api; companyId: string; config: LinearConfig };

  beforeEach(() => {
    clearMirrorCaches();
    harness = createTestHarness({ manifest });
    linear = fakeLinear({ labels: [], projectId: null });
    deps = { ctx: harness.ctx, linear: linear.api, companyId, config: teamConfig() };
  });

  it("waits for a new ancestor that will be mirrored, then creates the sub-issue", async () => {
    const now = new Date();
    harness.seed({ issues: [teamIssue("pc-parent", { createdAt: now }), teamIssue("pc-child", { parentId: "pc-parent" })] });
    const child = (await harness.ctx.issues.get("pc-child", companyId))!;
    expect(await syncMirror(deps, child)).toBe("not_owner_item");
    expect(linear.createInputs).toEqual([]);
    expect(harness.logs.some((l) => l.level === "warn")).toBe(false);
    await syncMirror(deps, (await harness.ctx.issues.get("pc-parent", companyId))!);
    expect(await syncMirror(deps, child)).toBe("created");
    expect(linear.createInputs[1]).toMatchObject({ parentId: teamIssueUuid(companyId, "pc-parent") });
  });

  it("passes over an ancestor whose create has failed for longer than the wait", async () => {
    const watch = ownerIssue("pc-watch", { assigneeUserId: null, assigneeAgentId: "agent-ra", originKind: ORIGIN_KIND, originId: "lin-bus-32" });
    harness.seed({ issues: [watch, teamIssue("pc-parent", { parentId: "pc-watch" }), teamIssue("pc-child", { parentId: "pc-parent" })] });
    const old = new Date(Date.now() - ANCESTOR_WAIT_MS - 1000).toISOString();
    await harness.ctx.state.set(ownerMirrorKey("pc-parent"), {
      companyId, paperclipIssueId: "pc-parent", linearIssueId: "lin-x", status: "pending", rule: "team", teamId: "team-bry", createdAt: old, attempts: 3,
    } satisfies MirrorRecord);
    expect(await syncMirror(deps, (await harness.ctx.issues.get("pc-child", companyId))!)).toBe("created");
    expect(linear.createInputs[0]).toMatchObject({ parentId: "lin-bus-32" });
  });

  it("waits while an ancestor's record is pending and young", async () => {
    harness.seed({ issues: [teamIssue("pc-parent"), teamIssue("pc-child", { parentId: "pc-parent" })] });
    await harness.ctx.state.set(ownerMirrorKey("pc-parent"), {
      companyId, paperclipIssueId: "pc-parent", linearIssueId: "lin-x", status: "pending", rule: "team", teamId: "team-bry", createdAt: new Date().toISOString(),
    } satisfies MirrorRecord);
    expect(await syncMirror(deps, (await harness.ctx.issues.get("pc-child", companyId))!)).toBe("not_owner_item");
    expect(linear.createInputs).toEqual([]);
  });
});

describe("team rule allowlist cost", () => {
  let harness: ReturnType<typeof createTestHarness>;
  let linear: ReturnType<typeof fakeLinear>;
  let deps: { ctx: typeof harness.ctx; linear: typeof linear.api; companyId: string; config: LinearConfig };

  beforeEach(() => {
    clearMirrorCaches();
    harness = createTestHarness({ manifest });
    linear = fakeLinear({ labels: [], projectId: null });
    deps = { ctx: harness.ctx, linear: linear.api, companyId, config: teamConfig() };
  });

  const warnings = (text: string) => harness.logs.filter((l) => l.level === "warn" && l.message.includes(text)).length;

  it("does not sync an unknown or a doubled team label, and warns once", async () => {
    harness.seed({ issues: [teamIssue("pc-1", { labels: [label("linear:DIL")] }), teamIssue("pc-2", { labels: [label("linear:BRY"), label("linear:BUS")] })] });
    for (let run = 0; run < 2; run++) expect(await reconcileMirrors(deps, Date.now())).toMatchObject({ listed: 0, created: 0 });
    expect(warnings("not in mirrorTeams")).toBe(1);
    expect(warnings("more than one")).toBe(1);
    expect(linear.tokenCount()).toBe(0);
  });

  it("parks a pending record whose team left mirrorTeams, with no Linear call", async () => {
    harness.seed({ issues: [teamIssue("pc-1", { labels: [label("linear:OPS")] })] });
    const pending: MirrorRecord = { companyId, paperclipIssueId: "pc-1", linearIssueId: "lin-x", status: "pending", rule: "team", teamId: "team-ops", createdAt: "x", attempts: 1 };
    await harness.ctx.state.set(ownerMirrorKey("pc-1"), pending);
    await harness.ctx.state.set(ownerIndexKey(companyId), ["pc-1"]);
    for (let run = 0; run < 2; run++) await reconcileMirrors(deps, Date.now());
    expect(await syncMirror(deps, (await harness.ctx.issues.get("pc-1", companyId))!)).toBe("waiting");
    expect(harness.getState(ownerMirrorKey("pc-1"))).toEqual(pending);
    expect(warnings("left mirrorTeams")).toBe(1);
    expect(linear.createInputs).toEqual([]);
  });

  it("counts the Linear checks of pending records against the per-run limit", async () => {
    let checks = 0;
    const counting: typeof linear.fetch = async (url, init) => {
      if (init.body.includes("OwnerIssues")) checks++;
      return linear.fetch(url, init);
    };
    const api = new LinearApi(counting, new AppTokenSource(counting, "client-1", "secret"));
    const ids = Array.from({ length: MIRROR_CREATE_LIMIT + 5 }, (_, i) => `pc-${i}`);
    // Each issue went to an agent before Linear confirmed it: each check reads Linear, then drops the record.
    harness.seed({ issues: ids.map((id) => teamIssue(id, { assigneeAgentId: "agent-ra" })) });
    for (const id of ids) {
      await harness.ctx.state.set(ownerMirrorKey(id), { companyId, paperclipIssueId: id, linearIssueId: `lin-${id}`, status: "pending", rule: "team", teamId: "team-bry", createdAt: "x" } satisfies MirrorRecord);
    }
    await harness.ctx.state.set(ownerIndexKey(companyId), ids);
    await reconcileMirrors({ ...deps, linear: api }, Date.now());
    // No record is linked, so there is no batch read: only the checks, up to the limit.
    expect(checks).toBe(MIRROR_CREATE_LIMIT);
  });
});
