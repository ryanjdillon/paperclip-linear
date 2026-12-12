// Check that the patched Paperclip runtime has what the plugins need. The
// Dockerfile runs this in the final stage after apply-paperclip-patches.sh;
// a failure fails the image build.
//
// - The host RPC handler issues.answerQuestions exists, is gated on
//   issue.interactions.respond, and passes its params to the host service.
// - The host service method answerQuestions (in buildHostServices, server.mjs)
//   runs its checks in order, refuses bad calls before the service, replays
//   a resolved card as applied:false, and passes the expected arguments.
// - The runner callback bridge allows GET /api/companies/:id/labels, and
//   still denies label create and label routes below it.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";

const runtimeDir = path.resolve(process.argv[2] ?? "/app/server/dist-runtime");

async function findRuntimeFile(marker) {
  for (const name of (await readdir(runtimeDir)).filter((n) => n.endsWith(".mjs")).sort()) {
    const file = path.join(runtimeDir, name);
    if ((await readFile(file, "utf8")).includes(marker)) return file;
  }
  throw new Error(`no file in ${runtimeDir} contains ${marker}`);
}

// Host RPC handlers: call them as the plugin worker manager does.
const factoryFile = await findRuntimeFile("function createHostClientHandlers(");
const { createHostClientHandlers } = await import(factoryFile);
assert.equal(typeof createHostClientHandlers, "function", `${factoryFile} does not export createHostClientHandlers`);

const params = {
  issueId: "issue-1",
  interactionId: "interaction-1",
  companyId: "company-1",
  answers: [{ questionId: "q1", optionIds: ["yes"] }],
  summaryMarkdown: null,
  actorUserId: "user-1",
};
const context = { invocationScope: { companyId: "company-1" } };
const calls = [];
const services = {
  issues: {
    async answerQuestions(received) {
      calls.push(received);
      return { interaction: { id: received.interactionId, status: "answered" }, applied: true };
    },
  },
};

const denied = createHostClientHandlers({ pluginId: "verify", capabilities: ["issue.interactions.read"], services });
assert.equal(typeof denied["issues.answerQuestions"], "function", "no issues.answerQuestions host handler");
await assert.rejects(
  denied["issues.answerQuestions"](params, context),
  (error) => String(error?.message).includes("issue.interactions.respond"),
  "issues.answerQuestions is not gated on issue.interactions.respond",
);
assert.equal(calls.length, 0);

const allowed = createHostClientHandlers({ pluginId: "verify", capabilities: ["issue.interactions.respond"], services });
const result = await allowed["issues.answerQuestions"](params, context);
assert.deepEqual(calls, [params], "the handler did not pass its params to the host service");
assert.equal(result.applied, true);

// Host service: buildHostServices is not exported and needs a database, so
// lift the patched answerQuestions method out of server.mjs and run it with
// stubs in place of the names it closes over. This checks its behaviour:
// which checks run, in which order, and what it passes to the service.
const serverFile = path.join(runtimeDir, "server.mjs");
const server = await readFile(serverFile, "utf8");
const hostStart = server.indexOf("function buildHostServices(");
assert.notEqual(hostStart, -1, "server.mjs has no buildHostServices");
const methodStart = server.indexOf("async answerQuestions(params) {", hostStart);
assert.notEqual(methodStart, -1, "buildHostServices has no answerQuestions");
const methodEnd = server.indexOf("\n      },\n", methodStart);
assert.notEqual(methodEnd, -1, "cannot find the end of answerQuestions in server.mjs: the bundle layout changed, rebase the patch");
const methodSource = server.slice(methodStart, methodEnd) + "\n}";

const closure = [
  "ensureCompanyId", "ensurePluginAvailableForCompany", "requireInCompany", "issues2",
  "requireActiveHumanMember", "interactions", "respondIssueThreadInteractionSchema",
  "validateNativeQuestionResponseInput", "logPluginActivity",
];
const build = new Function(...closure, `return { ${methodSource} };`);

function stubs({ issue = {}, interaction = {}, member = true } = {}) {
  const log = [];
  const theIssue = { id: "issue-1", companyId: "company-1", status: "in_progress", identifier: "PCL-1", ...issue };
  const card = { id: "interaction-1", issueId: "issue-1", companyId: "company-1", kind: "ask_user_questions", status: "pending", ...interaction };
  const deps = {
    ensureCompanyId: (id) => { log.push("ensureCompanyId"); return id; },
    ensurePluginAvailableForCompany: async () => { log.push("pluginAvailable"); },
    requireInCompany: (_name, record, companyId) => {
      log.push("requireInCompany");
      if (!record || record.companyId !== companyId) throw new Error("Issue not found");
      return record;
    },
    issues2: { getById: async () => theIssue },
    requireActiveHumanMember: async (_companyId, userId) => {
      log.push(`member:${userId}`);
      if (!member) throw new Error("not an active human member");
    },
    interactions: {
      getById: async () => { log.push("getInteraction"); return card; },
      answerQuestions: async (issueArg, interactionId, input, actor) => {
        log.push("service.answerQuestions");
        deps.serviceCall = { issueArg, interactionId, input, actor };
        return { ...card, status: "answered" };
      },
    },
    respondIssueThreadInteractionSchema: {
      parse: (body) => {
        log.push("schema.parse");
        if (!Array.isArray(body.answers) || body.answers.some((a) => !a.questionId)) throw new Error("invalid answers");
        return body;
      },
    },
    validateNativeQuestionResponseInput: async () => { log.push("nativeValidate"); },
    logPluginActivity: async (entry) => { log.push(`activity:${entry.action}`); },
  };
  const host = build(...closure.map((name) => deps[name]));
  return { host, log, deps };
}

{
  const { host, log, deps } = stubs();
  const out = await host.answerQuestions(params);
  assert.deepEqual(log, [
    "ensureCompanyId", "pluginAvailable", "requireInCompany", "member:user-1", "getInteraction",
    "schema.parse", "nativeValidate", "service.answerQuestions", "activity:issue.thread_interaction_answered",
  ], "answerQuestions does not run its checks in the expected order");
  assert.deepEqual(deps.serviceCall, {
    issueArg: { id: "issue-1", companyId: "company-1", status: "in_progress" },
    interactionId: "interaction-1",
    input: { answers: params.answers, summaryMarkdown: null },
    actor: { userId: "user-1" },
  }, "answerQuestions does not pass the expected arguments to the service");
  assert.equal(out.applied, true);
}
for (const [label, setup, call, message] of [
  ["no actor", {}, { ...params, actorUserId: undefined }, "actorUserId is required"],
  ["not a member", { member: false }, params, "not an active human member"],
  ["chat issue, other user", { issue: { conversationAgentId: "agent-1", conversationUserId: "user-2" } }, params, "conversation owner"],
  ["other issue", { interaction: { issueId: "issue-2" } }, params, "not found for this issue"],
  ["other kind", { interaction: { kind: "request_confirmation" } }, params, "cannot be answered"],
  ["invalid answers", {}, { ...params, answers: [{ questionId: "", optionIds: [] }] }, "invalid answers"],
]) {
  const { host, log } = stubs(setup);
  await assert.rejects(host.answerQuestions(call), (e) => String(e?.message).includes(message), `${label}: not refused`);
  assert.ok(!log.includes("service.answerQuestions"), `${label}: the service was called`);
}
{
  const { host, log } = stubs({ interaction: { status: "answered" } });
  const out = await host.answerQuestions(params);
  assert.equal(out.applied, false, "a card that is not pending does not replay as applied:false");
  assert.ok(!log.includes("service.answerQuestions") && !log.some((e) => e.startsWith("activity:")));
}

// Runner callback bridge: the host checks each relayed request against this
// allowlist. The HTTP/2 bridge uses the same array.
{
  const bridgeFile = await findRuntimeFile("Route not allowed: ");
  const { HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST: routes } = await import(bridgeFile);
  assert.ok(Array.isArray(routes), `${bridgeFile} does not export the bridge route allowlist`);
  const allowed = (method, p) => routes.some((r) => r.method === method && r.path.test(p));
  assert.ok(allowed("GET", "/api/companies/company-1/labels"), "the bridge does not allow GET labels");
  assert.ok(!allowed("POST", "/api/companies/company-1/labels"), "the bridge allows label create");
  assert.ok(!allowed("GET", "/api/companies/company-1/labels/x"), "the bridge allows a route below labels");
  assert.ok(!allowed("DELETE", "/api/labels/label-1"), "the bridge allows label delete");
}

console.log("paperclip patches: verified issues.answerQuestions and the bridge labels route");
process.exit(0);
