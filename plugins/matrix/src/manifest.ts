import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { configSchema } from "./config.js";

/**
 * Each capability is used; the README says what for. The plugin creates no
 * issues and reads no agent records. It invokes one agent only: the one that
 * asked an owner question, after the owner's answer.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: "ryanjdillon.paperclip-matrix",
  apiVersion: 1,
  version: "0.1.16",
  displayName: "Matrix owner chat",
  description: "Relays between Paperclip leads and the owner's Matrix rooms, through Hermes",
  author: "ryanjdillon",
  categories: ["connector"],
  capabilities: [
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
  ],
  instanceConfigSchema: configSchema as unknown as PaperclipPluginManifestV1["instanceConfigSchema"],
  jobs: [
    {
      jobKey: "reconcile",
      displayName: "Reconcile with Hermes",
      description: "Sends again the agent messages, cards and resolved cards that a lost event or a failed send left behind",
      schedule: "*/15 * * * *",
    },
  ],
  webhooks: [
    {
      endpointKey: "owner-chat",
      displayName: "Owner chat (Hermes)",
      description: "The owner's messages and answers from Matrix, signed by Hermes",
    },
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
};

export default manifest;
