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
// - An agent key cannot change its own sandbox and permission settings,
//   command settings, adapter or runner engine, and needs the change grant
//   to change its own defaultEnvironmentId, on PATCH /api/agents/:id and on
//   configuration rollback; an agent's write carries the write fence
//   (patch 0003).
// - gemini_local fails a turn that ends with Antigravity's usage limit text
//   as provider_quota, through the shared ACP engine; pi_local maps a 429
//   rate limit to a retryable transient failure and only a billing quota
//   error to provider_quota (patch 0004).
import { readFile, readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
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

// Agent routes (patch 0003): agentRoutes needs a database and many services,
// so lift the patched helpers and the patched call sites out of server.mjs
// and run them with stubs for the closure names. The agent harness, the
// runner config normaliser, forbidden() and authorizationDeniedDetails() are
// the real bundle exports, and the credential env rule is the bundle's own.
{
  function slice(text, startMarker, endMarker, from = 0, what = startMarker) {
    const start = text.indexOf(startMarker, from);
    assert.notEqual(start, -1, `the bundle has no ${what}: the layout changed, rebase patch 0003`);
    const end = text.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, `cannot find the end of ${what} in the bundle: rebase patch 0003`);
    return { start, end, text: text.slice(start, end) };
  }
  const routes = slice(server, "function agentRoutes(db, ", "\n}\n", 0, "agentRoutes");
  const helpers = slice(server, "  // ryanjdillon/paperclip-linear patch 0003", "  const POOL_AUTH_OVERRIDE_ENV_KEYS = [", routes.start, "the patch 0003 helpers");
  const envHelper = slice(server, "  async function assertCanSetOwnDefaultEnvironment(", "  function summarizeAgentUpdateDetails(", routes.start, "assertCanSetOwnDefaultEnvironment");
  const credentials = slice(server, "  const INHERITABLE_AGENT_CREDENTIAL_ENV_KEYS = {", "  async function applyHiringAgentAuthInheritance(", routes.start, "the credential env keys");

  // Each name that the lifted code takes from its scope must be declared in
  // agentRoutes outside the patch 0003 code, or imported by server.mjs.
  const patchHelpersEnd = server.indexOf("  const LOCAL_ADAPTER_CREDENTIAL_ENV_KEYS = {", helpers.start);
  const unpatchedRoutes = server.slice(routes.start, helpers.start) + server.slice(patchHelpersEnd, envHelper.start) + server.slice(envHelper.end, routes.end);
  const escape = (name) => {
    if (!/^[\w$]+$/.test(name)) throw new Error(`${name} is not a JavaScript identifier`);
    return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  };
  for (const name of [
    "asRecord7", "access2", "hasOwn3", "applyCreateDefaultsByAdapterType", "LOCAL_ADAPTER_CREDENTIAL_ENV_KEYS",
    "isInheritableCredentialReference", "INHERITABLE_AGENT_CREDENTIAL_ENV_KEYS",
  ]) {
    assert.ok(new RegExp(`(function ${escape(name)}\\(|const ${escape(name)} = )`).test(unpatchedRoutes),
      `${name} is not declared in agentRoutes: the bundle names changed, rebase patch 0003`);
  }
  const imports = server.slice(0, routes.start).match(/^import \{[^}]*\} from [^;]+;/gms) ?? [];
  for (const name of ["isDeepStrictEqual5", "agentHarnessType", "normalizeClaudeRunnerOptions", "forbidden", "authorizationDeniedDetails"]) {
    assert.ok(imports.some((block) => new RegExp(`(^|[\\s{,])(\\w+ as )?${escape(name)}\\s*[,}]`).test(block)),
      `server.mjs does not import ${name}: the bundle names changed, rebase patch 0003`);
  }

  // A call site must be inside its route and before the write.
  function callSite(route, write, startMarker, endMarker, what) {
    const r = slice(server, route, "\n  router.", routes.start, route);
    const site = slice(server, startMarker, endMarker, r.start, what);
    const writeAt = server.indexOf(write, r.start);
    assert.ok(site.end < r.end && writeAt !== -1 && site.end < writeAt, `${what} is not in its route before ${write}`);
    return { ...site, route: r };
  }
  const patchRoute = 'router.patch("/agents/:id", ';
  const rollbackRoute = 'router.post("/agents/:id/config-revisions/:revisionId/rollback", ';
  const patchAdapterChecks = callSite(patchRoute, "svc.update(",
    '      if (req.actor.type === "agent" && req.actor.agentId === existing.id) {\n        assertNoAgentRunSettingMutation(',
    "      const existingRunnerProvider = ", "the PATCH run setting and adapter checks");
  const patchEnvCheck = callSite(patchRoute, "svc.update(",
    "\n    await assertCanSetOwnDefaultEnvironment(", "\n    const nextAiConfig = ", "the PATCH defaultEnvironmentId check");
  // The environment check must run on every PATCH, so after the block that
  // runs only when the patch touches the adapter configuration.
  const adapterBlock = slice(server, "\n    if (touchesAdapterConfiguration) {\n", "\n    }\n", patchEnvCheck.route.start, "the PATCH adapter block");
  assert.ok(adapterBlock.start < patchAdapterChecks.start && patchAdapterChecks.end < adapterBlock.end,
    "the PATCH run setting checks are not in the adapter block");
  assert.ok(patchEnvCheck.start > adapterBlock.end, "the PATCH defaultEnvironmentId check is inside the adapter block");
  const rollbackChecks = callSite(rollbackRoute, "svc.rollbackConfigRevision(",
    '    if (req.actor.type === "agent" && req.actor.agentId === existing.id) {\n      assertNoAgentRunSettingMutation(',
    "    assertExternalInstructionsAdmin(req, existing);", "the rollback checks");
  // The write fence: both routes read it before their checks and pass it to
  // the write.
  for (const [route, write] of [[patchRoute, "...writeFence,\n"], [rollbackRoute, "}, writeFence);"]]) {
    const read = callSite(route, write.trim() === "...writeFence," ? "svc.update(" : "svc.rollbackConfigRevision(",
      "    const writeFence = agentWriteFence(req, existing);\n", "\n", `the write fence read in ${route}`);
    const writeAt = server.indexOf(write, read.end);
    assert.ok(writeAt !== -1 && writeAt < read.route.end, `${route} does not pass the write fence to the write`);
  }
  {
    const r = slice(server, patchRoute, "\n  router.", routes.start, patchRoute);
    const options = slice(server, "    const updateOptions = {\n", "\n    };\n", r.start, "the PATCH update options");
    assert.ok(options.text.includes("      ...writeFence,\n"), "the PATCH update options do not include the write fence");
    assert.ok(server.indexOf("svc.update(", r.start) > options.end, "the PATCH update options come after the write");
  }

  const sharedFile = await findRuntimeFile("function agentHarnessType(");
  const { agentHarnessType, normalizeClaudeRunnerOptions } = await import(sharedFile);
  const runnerFile = await findRuntimeFile("function normalizePaperclipRunnerAdapterConfig(");
  const { normalizePaperclipRunnerAdapterConfig } = await import(runnerFile);
  const errorsFile = await findRuntimeFile("function forbidden(");
  const { forbidden } = await import(errorsFile);
  const { authorizationDeniedDetails } = await import(factoryFile);
  for (const [name, fn] of Object.entries({ agentHarnessType, normalizeClaudeRunnerOptions, normalizePaperclipRunnerAdapterConfig, forbidden, authorizationDeniedDetails })) {
    assert.equal(typeof fn, "function", `the runtime does not export ${name}`);
  }

  // A small model of the PATCH route: it merges adapterConfig into the stored
  // config (or takes the sent config when adapterType changes or with
  // replaceAdapterConfig), normalises a runner config, and runs the run
  // setting and adapter checks only when the patch touches the adapter
  // configuration. The defaultEnvironmentId check runs on every patch.
  const closure = [
    "applyCreateDefaultsByAdapterType", "agentHarnessType", "normalizeClaudeRunnerOptions", "isDeepStrictEqual5",
    "asRecord7", "forbidden", "authorizationDeniedDetails", "access2", "hasOwn3", "normalizePaperclipRunnerAdapterConfig",
  ];
  const build = new Function(...closure, `${credentials.text}\n${helpers.text}\n${envHelper.text}\nreturn {
    agentWriteFence,
    async patch(req, existing, patchData) {
      const existingAdapterConfig = asRecord7(existing.adapterConfig) ?? {};
      const replaceAdapterConfig = patchData.replaceAdapterConfig === true;
      if (hasOwn3(patchData, "adapterType") || hasOwn3(patchData, "adapterConfig")) {
        const requestedAdapterType = patchData.adapterType ?? existing.adapterType;
        const changingAdapterType = requestedAdapterType !== existing.adapterType;
        const requested = patchData.adapterConfig ?? null;
        let rawEffectiveAdapterConfig = requested
          ? (changingAdapterType || replaceAdapterConfig ? { ...requested } : { ...existingAdapterConfig, ...requested })
          : (changingAdapterType ? {} : existingAdapterConfig);
        if (requestedAdapterType === "paperclip_runner") {
          rawEffectiveAdapterConfig = normalizePaperclipRunnerAdapterConfig(requestedAdapterType, rawEffectiveAdapterConfig);
        }
${patchAdapterChecks.text}
      }
${patchEnvCheck.text}
    },
    async rollback(req, existing, rollbackConfig) {
      const rollbackAdapterType = rollbackConfig.adapterType;
      const rollbackAdapterConfig = asRecord7(rollbackConfig.adapterConfig) ?? {};
${rollbackChecks.text}
    },
  };`);

  // The model leaves out the release's other agent checks, such as the
  // host-command check (assertNoAgentLocalAdapterHostCommandMutation) and the
  // homeMode check. A case that passes here proves only that the patch 0003
  // checks allow it, not that the real route returns 200.
  function agentRoutesWith({ grant = false } = {}) {
    const decisions = [];
    const access = {
      async decide(input) {
        decisions.push(input);
        const allowed = grant || !input.scope?.requiresChangeGrant;
        return { allowed, action: input.action, reason: allowed ? "allow_self" : "deny_no_grant", explanation: "verify" };
      },
    };
    const asRecord = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
    const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    // Create defaults: the runner normaliser is real; the other adapters'
    // defaults are a stub, and no case below depends on them.
    const createDefaults = (type, config) =>
      type === "paperclip_runner" ? normalizePaperclipRunnerAdapterConfig(type, { ...config }) : { ...config };
    const deps = {
      applyCreateDefaultsByAdapterType: createDefaults, agentHarnessType, normalizeClaudeRunnerOptions,
      isDeepStrictEqual5: isDeepStrictEqual, asRecord7: asRecord, forbidden, authorizationDeniedDetails, access2: access,
      hasOwn3: hasOwn, normalizePaperclipRunnerAdapterConfig,
    };
    return { ...build(...closure.map((name) => deps[name])), decisions };
  }

  const agentId = "agent-1";
  const secretRef = { type: "secret_ref", secretId: "secret-1" };
  const existing = {
    id: agentId, companyId: "company-1", adapterType: "claude_local", runtimeConfig: {}, defaultEnvironmentId: null,
    adapterConfig: { model: "claude-sonnet-4-5", dangerouslySkipPermissions: false, env: { FOO: "bar", ANTHROPIC_API_KEY: secretRef }, args: ["--safe"] },
  };
  const plain = { ...existing, adapterConfig: { model: "claude-sonnet-4-5", dangerouslySkipPermissions: false } };
  const legacyRunner = { ...existing, adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "codex", model: "gpt-5.4" } };
  const self = { actor: { type: "agent", agentId, companyId: "company-1" } };
  const peer = { actor: { type: "agent", agentId: "agent-2", companyId: "company-1" } };
  const board = { actor: { type: "board", userId: "user-1" } };
  const denied = (message) => (e) => e?.status === 403 && String(e?.message).includes(message);

  const changes = [
    ["defaultEnvironmentId", existing, { defaultEnvironmentId: "env-1" }, "own run environment (defaultEnvironmentId)"],
    ["adapterConfig.dangerouslySkipPermissions", existing, { adapterConfig: { dangerouslySkipPermissions: true } }, "sandbox and permission settings (dangerouslySkipPermissions)"],
    ["a protected key dropped by replaceAdapterConfig", plain, { adapterConfig: { model: "claude-sonnet-4-5" }, replaceAdapterConfig: true }, "sandbox and permission settings (dangerouslySkipPermissions)"],
    ["an empty env", existing, { adapterConfig: { env: {} } }, "command settings of this agent (env)"],
    ["args dropped by replaceAdapterConfig", existing, { adapterConfig: { model: "claude-sonnet-4-5", dangerouslySkipPermissions: false, env: existing.adapterConfig.env }, replaceAdapterConfig: true }, "command settings of this agent (args)"],
    ["extraArgs", existing, { adapterConfig: { extraArgs: ["--yolo"] } }, "command settings of this agent (extraArgs)"],
    // The request replaces the whole env, so a credential reference sent
    // alone over a stored env with other entries drops them.
    ["only a credential reference over a mixed env", existing, { adapterConfig: { env: { ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "secret-2" } } } }, "command settings of this agent (env)"],
    ["adapterType", plain, { adapterType: "codex_local", adapterConfig: { model: "gpt-5.4", dangerouslySkipPermissions: false } }, "adapter or harness"],
    ["the runner engine (acpx codex to codex)", legacyRunner, { adapterConfig: { model: "gpt-5.5" } }, "runner engine of this agent (provider, acpxAgent)"],
  ];
  for (const [label, stored, patch, message] of changes) {
    await assert.rejects(agentRoutesWith().patch(self, stored, patch), denied(message), `self PATCH of ${label} is not refused with 403`);
  }
  {
    const r = agentRoutesWith();
    await r.patch(self, existing, { defaultEnvironmentId: "env-1" }).catch(() => {});
    assert.ok(r.decisions.some((d) => d.scope?.requiresChangeGrant === true && d.resource?.agentId === agentId),
      "self PATCH of defaultEnvironmentId does not ask for the change grant");
    await agentRoutesWith({ grant: true }).patch(self, existing, { defaultEnvironmentId: "env-1" });
  }
  for (const [who, req] of [["a board user", board], ["another agent", peer]]) {
    for (const [label, stored, patch] of changes) {
      const r = agentRoutesWith();
      await assert.doesNotReject(r.patch(req, stored, patch), `${who}: PATCH of ${label} is refused`);
      assert.equal(r.decisions.length, 0, `${who}: PATCH of ${label} asked for a grant`);
    }
  }
  for (const [label, stored, patch] of [
    ["a non-protected adapterConfig key", { adapterConfig: { model: "claude-opus-4-1" } }],
    ["a protected key with its stored value", { adapterConfig: { dangerouslySkipPermissions: false } }],
    ["null for an unset protected key", { adapterConfig: { networkScope: null } }],
    ["defaultEnvironmentId with its stored value", { defaultEnvironmentId: null }],
    ["a profile field", { title: "Engineer" }],
  ].map(([label, patch]) => [label, existing, patch]).concat([
    ["only a credential reference over an env of credential references", { ...plain, adapterConfig: { ...plain.adapterConfig, env: { ANTHROPIC_API_KEY: secretRef } } },
      { adapterConfig: { env: { ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "secret-2" } } } }],
    ["the drop of an empty stored args list", { ...plain, adapterConfig: { ...plain.adapterConfig, args: [] } },
      { adapterConfig: { model: "claude-sonnet-4-5", dangerouslySkipPermissions: false }, replaceAdapterConfig: true }],
  ])) {
    const r = agentRoutesWith();
    await assert.doesNotReject(r.patch(self, stored, patch), `self PATCH of ${label} is refused`);
    assert.equal(r.decisions.length, 0, `self PATCH of ${label} asked for a grant`);
  }

  const revision = (extra) => ({ adapterType: "claude_local", adapterConfig: existing.adapterConfig, runtimeConfig: {}, defaultEnvironmentId: null, ...extra });
  const rollbacks = [
    ["another environment", existing, revision({ defaultEnvironmentId: "env-1" }), "own run environment (defaultEnvironmentId)"],
    ["a permission setting", existing, revision({ adapterConfig: { ...existing.adapterConfig, dangerouslySkipPermissions: true } }), "sandbox and permission settings (dangerouslySkipPermissions)"],
    ["a revision without env", existing, revision({ adapterConfig: { ...existing.adapterConfig, env: undefined } }), "command settings of this agent (env)"],
    ["another adapter", plain, revision({ adapterType: "codex_local", adapterConfig: { model: "gpt-5.4", dangerouslySkipPermissions: false } }), "adapter or harness"],
    ["another runner engine", legacyRunner, revision({ adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: "gpt-5.4" } }), "runner engine of this agent"],
  ];
  for (const [label, stored, config, message] of rollbacks) {
    await assert.rejects(agentRoutesWith().rollback(self, stored, config), denied(message), `self rollback to ${label} is not refused with 403`);
    await assert.doesNotReject(agentRoutesWith().rollback(board, stored, config), `a board rollback to ${label} is refused`);
    await assert.doesNotReject(agentRoutesWith().rollback(peer, stored, config), `another agent's rollback to ${label} is refused`);
  }
  await assert.doesNotReject(agentRoutesWith().rollback(self, existing, revision({ adapterConfig: { ...existing.adapterConfig, model: "claude-opus-4-1" } })),
    "a self rollback that changes only the model is refused");

  // The write fence: an agent's write carries a copy of the configuration
  // that the route read; a board user's write does not.
  {
    const { agentWriteFence } = agentRoutesWith();
    const fence = agentWriteFence(self, existing);
    assert.deepEqual(fence, { expectedConfiguration: {
      adapterType: existing.adapterType, adapterConfig: existing.adapterConfig,
      runtimeConfig: existing.runtimeConfig, defaultEnvironmentId: existing.defaultEnvironmentId,
    } }, "the write fence does not hold the read configuration");
    assert.notEqual(fence.expectedConfiguration.adapterConfig, existing.adapterConfig, "the write fence does not copy the read configuration");
    assert.deepEqual(agentWriteFence(peer, existing).expectedConfiguration, fence.expectedConfiguration, "another agent's write is not fenced");
    assert.deepEqual(agentWriteFence(board, existing), {}, "a board user's write is fenced");
  }

  // The rollback service passes the fence to the save, which rejects a
  // stale write (the release's updateAgentConfiguration).
  {
    const serviceFile = await findRuntimeFile("    rollbackConfigRevision: async (id, revisionId, actor, options) => {");
    const serviceSource = await readFile(serviceFile, "utf8");
    const method = slice(serviceSource, "    rollbackConfigRevision: async (id, revisionId, actor, options) => {", "\n    },\n", 0, "rollbackConfigRevision");
    const names = ["db", "agentConfigRevisions", "and6", "eq6", "containsRedactedMarker", "unprocessable", "configPatchFromSnapshot", "updateAgent"];
    const service = new Function(...names, `return {\n${method.text.replace(/^ {4}/, "")}\n} };`);
    const saves = [];
    const deps = {
      db: { select: () => ({ from: () => ({ where: () => ({ then: (fn) => Promise.resolve(fn([{ id: "revision-1", afterConfig: {} }])) }) }) }) },
      agentConfigRevisions: { agentId: "agentId", id: "id" }, and6: () => null, eq6: () => null,
      containsRedactedMarker: () => false, unprocessable: (m) => new Error(m), configPatchFromSnapshot: () => ({ name: "patch" }),
      updateAgent: async (id, patch, options) => { saves.push(options); return { id }; },
    };
    const svc = service(...names.map((name) => deps[name]));
    const expectedConfiguration = { adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, defaultEnvironmentId: null };
    await svc.rollbackConfigRevision("agent-1", "revision-1", {}, { expectedConfiguration });
    await svc.rollbackConfigRevision("agent-1", "revision-1", {}, {});
    await svc.rollbackConfigRevision("agent-1", "revision-1", {});
    assert.deepEqual(saves[0].expectedConfiguration, expectedConfiguration, "rollbackConfigRevision does not pass the write fence to the save");
    assert.ok(!("expectedConfiguration" in saves[1]) && !("expectedConfiguration" in saves[2]), "rollbackConfigRevision adds a write fence that it was not given");
    assert.equal(saves[0].recordRevision.source, "rollback");
  }
}

// Provider errors (patch 0004): lift the helpers out of their chunks and
// call them, and check that the engine, gemini_local and pi_local call them
// where the patch puts them.
{
  function block(text, name, file) {
    const begin = `// ryanjdillon/paperclip-linear patch 0004 (DIL-1174) begin: ${name}\n`;
    const end = `// ryanjdillon/paperclip-linear patch 0004 (DIL-1174) end: ${name}\n`;
    const start = text.indexOf(begin);
    assert.notEqual(start, -1, `${file} has no patch 0004 ${name}: rebase patch 0004`);
    const stop = text.indexOf(end, start);
    assert.notEqual(stop, -1, `${file} has no end of patch 0004 ${name}`);
    return text.slice(start, stop);
  }
  function within(text, startMarker, endMarker, what) {
    const start = text.indexOf(startMarker);
    assert.notEqual(start, -1, `the bundle has no ${what}: rebase patch 0004`);
    const end = text.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, `cannot find the end of ${what}: rebase patch 0004`);
    return text.slice(start, end);
  }

  const engineFile = await findRuntimeFile("function classifyCompletedAcpxTurn(");
  const engine = await readFile(engineFile, "utf8");
  const adaptersFile = await findRuntimeFile("function classifyAgyCompletedTurn(");
  const adapters = await readFile(adaptersFile, "utf8");
  const classifyCompletedAcpxTurn = new Function(`${block(engine, "classifyCompletedAcpxTurn", engineFile)}\nreturn classifyCompletedAcpxTurn;`)();
  const classifyAgyCompletedTurn = new Function(`${block(adapters, "classifyAgyCompletedTurn", adaptersFile)}\nreturn classifyAgyCompletedTurn;`)();
  const classifyPiProviderError = new Function(`${block(adapters, "classifyPiProviderError", adaptersFile)}\nreturn classifyPiProviderError;`)();

  // agy: the exact text of quota_errors.py, in its three forms.
  const now = new Date("2026-12-30T12:00:00.000Z");
  const header = "Usage Limit Reached\n\nYou have reached your current quota for this period.";
  const quota = (text) => classifyAgyCompletedTurn({ finalOutputText: text }, now);
  assert.deepEqual(quota(`${header} Your limit will reset in 4 days, 23 hours.`), {
    errorCode: "provider_quota", errorFamily: "provider_quota", retryNotBefore: "2027-01-04T12:00:00.000Z",
    message: "Antigravity: Usage Limit Reached You have reached your current quota for this period. Your limit will reset in 4 days, 23 hours.",
  }, "the agy usage limit with a reset delay");
  assert.equal(quota(`${header} Your limit will reset in 1 day, 5 minutes.`).retryNotBefore, "2026-12-31T12:06:00.000Z");
  assert.equal(quota(`${header} Your limit will reset in 1 second.`).retryNotBefore, "2026-12-30T12:00:02.000Z");
  assert.equal(quota(`${header} Your limit will reset on Jan 2, 2027 07:30 UTC.`).retryNotBefore, "2027-01-02T07:31:00.000Z");
  assert.equal(quota(`\n${header}\n`).errorCode, "provider_quota", "the agy usage limit with no reset time");
  assert.ok(!("retryNotBefore" in quota(header)), "a reset time without one in the text");
  assert.ok(!("retryNotBefore" in quota(`${header} Your limit will reset on Feb 31, 2027 07:30 UTC.`)), "a reset date that does not exist");
  for (const text of [
    `I got this: ${header}`,
    `${header} Your limit will reset in 4 days. I will try again then.`,
    `${header} Your limit will reset soon.`,
    "Usage Limit Reached",
    "**Usage Limit Reached**\n\nYou have reached your current quota for this period.",
    "",
  ]) {
    assert.equal(quota(text), null, `classifyAgyCompletedTurn matched ${JSON.stringify(text)}`);
  }
  assert.equal(classifyAgyCompletedTurn({}, now), null);

  // The engine fails only a completed turn, and only on the classifier's word.
  const completed = { status: "completed", stopReason: "end_turn" };
  const failure = classifyCompletedAcpxTurn(classifyAgyCompletedTurn, completed, `${header} Your limit will reset in 2 hours.`, now);
  assert.equal(failure.terminal.status, "failed");
  assert.ok(failure.terminal.error instanceof Error && failure.terminal.error.message.startsWith("Antigravity: Usage Limit Reached"));
  assert.deepEqual(failure.classification, { errorCode: "provider_quota", errorFamily: "provider_quota", retryNotBefore: "2026-12-30T15:00:00.000Z" });
  assert.equal(classifyCompletedAcpxTurn(classifyAgyCompletedTurn, completed, null, now), null, "a turn with a tool call after the text");
  assert.equal(classifyCompletedAcpxTurn(classifyAgyCompletedTurn, { status: "failed", error: new Error("x") }, header, now), null, "a failed turn");
  assert.equal(classifyCompletedAcpxTurn(classifyAgyCompletedTurn, { status: "cancelled" }, header, now), null, "a cancelled turn");
  assert.equal(classifyCompletedAcpxTurn(undefined, completed, header, now), null, "an adapter with no classifier");
  assert.equal(classifyCompletedAcpxTurn(classifyAgyCompletedTurn, completed, "Done.", now), null, "a normal turn");

  // The engine keeps the last output chunk, forgets it at a tool call, and
  // classifies before it reads the terminal.
  const relay = within(engine, "              if (event.type === \"text_delta\" && event.stream !== \"thought\") {\n", "              if (event.type === \"status\" && event.tag === \"usage_update\") {", "the engine's output relay");
  assert.ok(relay.includes("currentOutputChunk.push(event.text);\n                finalOutputText = event.text;\n"), "the engine does not keep the last output chunk");
  assert.ok(relay.includes("flushOutputSegment();\n                finalOutputText = null;\n"), "the engine does not forget the output chunk at a tool call");
  const finalize = within(engine, "        const stepTurnFinalize = async (input) => {\n", "            const timedOut2 = input.timedOut;\n", "the engine's turn finalize");
  assert.ok(finalize.includes("classifyCompletedAcpxTurn(deps.classifyCompletedTurn, input.terminal, finalOutputText, new Date(now()))"), "the engine does not classify a completed turn");
  assert.ok(finalize.includes("if (completedTurnFailure) terminalFailureClassification = completedTurnFailure.classification;\n            const terminal = completedTurnFailure?.terminal ?? input.terminal;\n"), "the engine does not use the classified failure");
  const geminiDefaults = within(adapters, "function withGeminiAcpDefaults(options) {\n", "\n}\n", "withGeminiAcpDefaults");
  assert.match(geminiDefaults, /classifyCompletedTurn: classifyAgyCompletedTurn,\n\s+\.\.\.options,\n\s+adapterType: "gemini_local",/, "gemini_local does not pass the agy classifier");
  assert.equal((adapters.match(/classifyCompletedTurn: classifyAgyCompletedTurn/g) ?? []).length, 1, "another adapter passes the agy classifier");
  assert.equal((engine.match(/deps\.classifyCompletedTurn/g) ?? []).length, 1);

  // pi: a 429 is a retryable rate limit; only a billing quota is provider_quota.
  const rateLimited = { errorCode: "pi_rate_limited", errorFamily: "transient_upstream" };
  const providerQuota = { errorCode: "provider_quota", errorFamily: "provider_quota" };
  for (const [errors, expected] of [
    [["429 status code (no body)"], rateLimited],
    [["429 Rate limit exceeded"], rateLimited],
    [["429 Too many requests: quota of 240 requests per minute exceeded"], rateLimited],
    [["Rate limit reached for requests"], rateLimited],
    [["429 You exceeded your current quota, please check your plan and billing details."], providerQuota],
    [["429 insufficient_quota"], providerQuota],
    [["402 Payment Required"], providerQuota],
    [["Insufficient credits"], providerQuota],
    [["500 Internal server error"], null],
    [["503 rate limit"], null],
    [["400 maximum context length exceeded"], null],
    [["Pi exhausted automatic retries without producing a response."], null],
    [["429 Rate limit exceeded", "400 bad request"], null],
    [["400 bad request", "429 status code (no body)"], rateLimited],
    [[], null],
    [["   "], null],
  ]) {
    assert.deepEqual(classifyPiProviderError(errors), expected, `classifyPiProviderError(${JSON.stringify(errors)})`);
  }
  const piResult = within(adapters, "      const fallbackErrorMessage = parsedError || stderrLine || `Pi exited with code ${rawExitCode ?? -1}`;\n", "        usage: {\n", "pi_local's result");
  assert.ok(piResult.includes("const providerFailure = (effectiveExitCode ?? 0) !== 0 && !attempt2.proc.errorCode ? classifyPiProviderError(attempt2.parsed.errors) : null;"), "pi_local does not classify a failed run's provider error");
  assert.ok(piResult.includes("errorCode: attempt2.proc.errorCode ?? providerFailure?.errorCode ?? null,\n        ...providerFailure ? { errorFamily: providerFailure.errorFamily } : {},"), "pi_local does not return the classified error");
}

console.log("paperclip patches: verified issues.answerQuestions, the bridge labels route, the agent self-edit checks and the provider error classification");
process.exit(0);
