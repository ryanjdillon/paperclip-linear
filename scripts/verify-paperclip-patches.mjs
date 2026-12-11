// Check that the patched Paperclip runtime has what the plugins need. The
// Dockerfile runs this in the final stage after apply-paperclip-patches.sh;
// a failure fails the image build.
//
// - The host RPC handler issues.answerQuestions exists, is gated on
//   issue.interactions.respond, and passes its params to the host service.
// - The host service (buildHostServices in server.mjs) has answerQuestions.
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

// Host service: buildHostServices is not exported, so check the source text.
const serverFile = path.join(runtimeDir, "server.mjs");
const server = await readFile(serverFile, "utf8");
const start = server.indexOf("function buildHostServices(");
assert.notEqual(start, -1, "server.mjs has no buildHostServices");
const method = server.indexOf("async answerQuestions(params)", start);
assert.notEqual(method, -1, "buildHostServices has no answerQuestions");
const body = server.slice(method, server.indexOf("\n      },\n", method));
for (const needed of [
  "requireActiveHumanMember(companyId, params.actorUserId)",
  'current.kind !== "ask_user_questions"',
  'current.status !== "pending"',
  "respondIssueThreadInteractionSchema.parse(",
  "validateNativeQuestionResponseInput(",
  "interactions.answerQuestions(",
]) {
  assert.ok(body.includes(needed), `answerQuestions does not call ${needed}`);
}

console.log("paperclip patches: verified issues.answerQuestions");
process.exit(0);
