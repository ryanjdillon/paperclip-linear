import { describe, expect, it } from "vitest";
import { DEFAULT_HERMES_URL, leadForAgent, parseConfig } from "../src/config.js";
import { ownerQuestionView } from "../src/cards.js";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { OWNER_QUESTION_TEXT, rawConfig } from "./fakes.js";

describe("config", () => {
  it("accepts a complete config and fills in the Hermes URL", () => {
    const parsed = parseConfig(rawConfig);
    expect("config" in parsed && parsed.config.hermesUrl).toBe(DEFAULT_HERMES_URL);
  });

  it("reports what is missing or wrong", async () => {
    const result = await plugin.definition.onValidateConfig?.({
      leads: { COS: { agentId: "a" }, x: { agentId: "a", chatIssueId: "i" }, y: { agentId: "b", chatIssueId: "i" } },
      hermesUrl: "http://plain",
      inboundSecret: "not-a-ref",
    });
    expect(result?.ok).toBe(false);
    expect(result?.errors).toEqual(
      expect.arrayContaining([
        "ownerUserId is required",
        "inboundSecret must be a secret reference",
        "outboundSecret must be a secret reference",
        "hermesUrl must be an https URL",
        "lead name COS must be lower-case letters, digits and dashes",
        "lead COS needs agentId and chatIssueId",
        "lead y shares its chatIssueId with another lead",
      ]),
    );
  });

  it("picks the first lead name in sort order when two leads share an agent", () => {
    const parsed = parseConfig({ ...rawConfig, leads: { zed: { agentId: "a", chatIssueId: "i1" }, alpha: { agentId: "a", chatIssueId: "i2" } } });
    expect("config" in parsed && leadForAgent(parsed.config, "a")).toBe("alpha");
  });
});

describe("manifest", () => {
  it("declares the key, the webhook, the 15-minute reconcile job and only the capabilities it uses", () => {
    expect(manifest.id).toBe("ryanjdillon.paperclip-matrix");
    expect(manifest.webhooks?.map((w) => w.endpointKey)).toEqual(["owner-chat"]);
    expect(manifest.jobs?.map((j) => [j.jobKey, j.schedule])).toEqual([["reconcile", "*/15 * * * *"]]);
    expect([...manifest.capabilities].sort()).toEqual(
      [
        "webhooks.receive",
        "secrets.read-ref",
        "events.subscribe",
        "issues.read",
        "issue.comments.read",
        "issue.comments.create",
        "issue.comments.create_human_attributed",
        "issue.interactions.read",
        "issue.interactions.respond",
        "agents.invoke",
        "plugin.state.read",
        "plugin.state.write",
        "jobs.schedule",
        "http.outbound",
      ].sort(),
    );
  });
});

describe("owner question parsing", () => {
  it("reads the question and the numbered options, and numbers them 1, 2, 3", () => {
    const view = ownerQuestionView({ title: "T", description: OWNER_QUESTION_TEXT.replace("2. Wait", "5. Wait") });
    expect(view.prompt).toBe("Start the POC for the bottom-coat tool?");
    expect(view.options.map((o) => o.index)).toEqual([1, 2]);
    expect(view.options[1].label).toBe("Wait: no action until the next review.");
  });
});

describe("queueLeads", () => {
  const withoutQueue = () => {
    const { queueLeads: _unused, ...rest } = rawConfig;
    return rest;
  };

  it("is cos by default, when the config has a cos lead", () => {
    const parsed = parseConfig(withoutQueue());
    expect("config" in parsed && parsed.config.queueLeads).toEqual(["cos"]);
  });

  it("leaves out the default when the config has no cos lead", () => {
    const parsed = parseConfig({ ...withoutQueue(), leads: { research: { agentId: "a", chatIssueId: "i" } } });
    expect("config" in parsed && parsed.config.queueLeads).toEqual([]);
  });

  it("takes an empty list to turn the queue off, and refuses a lead that does not exist", () => {
    const off = parseConfig({ ...rawConfig, queueLeads: [] });
    expect("config" in off && off.config.queueLeads).toEqual([]);
    expect(parseConfig({ ...rawConfig, queueLeads: ["nobody"] })).toEqual({ problems: ["queueLeads names nobody, which is not a lead"] });
    expect(parseConfig({ ...rawConfig, queueLeads: "cos" })).toEqual({ problems: ["queueLeads must be a list of lead names"] });
  });
});
