/** A shared Paperclip secret reference, as stored in plugin config. */
export interface SecretRef {
  type: "secret_ref";
  secretId: string;
  version?: number;
}

/** One lead that the owner chats with in a Matrix room. */
export interface LeadConfig {
  /** The lead's Paperclip agent id. Its owner questions and cards go to this lead's room. */
  agentId: string;
  /** The lead's standing "Owner chat: <lead>" issue. The owner's text goes here. */
  chatIssueId: string;
}

/** One company's plugin configuration. */
export interface MatrixConfig {
  /** The owner's Paperclip user id. Relayed text and answers are attributed to this user. */
  ownerUserId: string;
  /** Leads by name, as Hermes names them (for example `cos`). */
  leads: Record<string, LeadConfig>;
  /** Where the plugin sends messages for the owner. */
  hermesUrl: string;
  /** The secret that signs messages from Hermes to the plugin. */
  inboundSecret: SecretRef;
  /** The secret that signs messages from the plugin to Hermes. */
  outboundSecret: SecretRef;
  /**
   * The leads whose room has a decision queue (DIL-1158). Their cards and
   * owner questions go to the owner one at a time; other leads get each card
   * at once, as before.
   */
  queueLeads: string[];
}

export const DEFAULT_HERMES_URL = "https://hermes.dillonteknisk.no/webhooks/paperclip";

/** The leads with a decision queue when the config names none. */
export const DEFAULT_QUEUE_LEADS = ["cos"];

/**
 * A Paperclip secret id. The server validates a secret-ref field against the
 * binding's secret id, so this pattern refuses a plaintext secret in the field.
 */
const secretIdPattern = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

/** A lead name: lower-case letters, digits and dashes, as in a Hermes room map. */
const LEAD_NAME = /^[a-z][a-z0-9-]*$/;

/** JSON Schema shown to the operator in Paperclip's plugin settings. */
export const configSchema = {
  type: "object",
  required: ["ownerUserId", "leads", "inboundSecret", "outboundSecret"],
  properties: {
    ownerUserId: { type: "string", title: "The owner's Paperclip user id" },
    leads: {
      type: "object",
      title: "Leads",
      description: "Lead name (as in Hermes) to the lead's agent and its owner chat issue",
      additionalProperties: {
        type: "object",
        required: ["agentId", "chatIssueId"],
        properties: {
          agentId: { type: "string", title: "Paperclip agent id" },
          chatIssueId: { type: "string", title: "Paperclip issue id of the owner chat" },
        },
      },
    },
    hermesUrl: { type: "string", title: "Hermes webhook URL", format: "uri", default: DEFAULT_HERMES_URL },
    queueLeads: {
      type: "array",
      title: "Leads with a decision queue",
      description: "The owner gets these leads' decisions one at a time. Default: cos. An empty list turns the queue off.",
      items: { type: "string" },
      default: DEFAULT_QUEUE_LEADS,
    },
    inboundSecret: {
      type: "string",
      title: "Signing secret, Hermes to plugin",
      format: "secret-ref",
      pattern: secretIdPattern,
    },
    outboundSecret: {
      type: "string",
      title: "Signing secret, plugin to Hermes",
      format: "secret-ref",
      pattern: secretIdPattern,
    },
  },
} as const;

function isSecretRef(value: unknown): value is SecretRef {
  const ref = value as Partial<SecretRef> | undefined;
  return Boolean(ref && ref.type === "secret_ref" && typeof ref.secretId === "string");
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Parse stored config; returns the problems instead of throwing. */
export function parseConfig(raw: Record<string, unknown>): { config: MatrixConfig } | { problems: string[] } {
  const problems: string[] = [];
  if (!nonEmpty(raw.ownerUserId)) problems.push("ownerUserId is required");
  if (!isSecretRef(raw.inboundSecret)) problems.push("inboundSecret must be a secret reference");
  if (!isSecretRef(raw.outboundSecret)) problems.push("outboundSecret must be a secret reference");
  const hermesUrl = raw.hermesUrl === undefined || raw.hermesUrl === "" ? DEFAULT_HERMES_URL : raw.hermesUrl;
  if (typeof hermesUrl !== "string" || !/^https:\/\//.test(hermesUrl)) problems.push("hermesUrl must be an https URL");
  const leads: Record<string, LeadConfig> = {};
  const rawLeads = raw.leads;
  if (typeof rawLeads !== "object" || rawLeads === null || Array.isArray(rawLeads)) {
    problems.push("leads must be an object");
  } else {
    const chatIssues = new Set<string>();
    for (const [name, lead] of Object.entries(rawLeads as Record<string, unknown>)) {
      if (!LEAD_NAME.test(name)) problems.push(`lead name ${name} must be lower-case letters, digits and dashes`);
      const { agentId, chatIssueId } = (lead ?? {}) as Partial<LeadConfig>;
      if (!nonEmpty(agentId) || !nonEmpty(chatIssueId)) {
        problems.push(`lead ${name} needs agentId and chatIssueId`);
        continue;
      }
      if (chatIssues.has(chatIssueId.trim())) problems.push(`lead ${name} shares its chatIssueId with another lead`);
      chatIssues.add(chatIssueId.trim());
      leads[name] = { agentId: agentId.trim(), chatIssueId: chatIssueId.trim() };
    }
    if (Object.keys(leads).length === 0 && problems.length === 0) problems.push("leads needs at least one lead");
  }
  const rawQueue = raw.queueLeads === undefined ? DEFAULT_QUEUE_LEADS : raw.queueLeads;
  let queueLeads: string[] = [];
  if (!Array.isArray(rawQueue) || !rawQueue.every((name) => typeof name === "string")) {
    problems.push("queueLeads must be a list of lead names");
  } else {
    // A default lead that the config does not have is left out; a named one must exist.
    queueLeads = [...new Set(rawQueue as string[])].filter((name) => raw.queueLeads !== undefined || name in leads).sort();
    for (const name of queueLeads) if (!(name in leads)) problems.push(`queueLeads names ${name}, which is not a lead`);
  }
  if (problems.length > 0) return { problems };
  return {
    config: {
      ownerUserId: (raw.ownerUserId as string).trim(),
      leads,
      hermesUrl: hermesUrl as string,
      inboundSecret: raw.inboundSecret as SecretRef,
      outboundSecret: raw.outboundSecret as SecretRef,
      queueLeads,
    },
  };
}

/** The lead whose chat issue is `issueId`, or undefined. */
export function leadForChatIssue(config: MatrixConfig, issueId: string): string | undefined {
  return sortedLeads(config).find(([, lead]) => lead.chatIssueId === issueId)?.[0];
}

/**
 * The lead whose agent is `agentId`, or undefined. Two leads can name the same
 * agent; the first name in sort order wins, so the answer does not depend on
 * the order of the config keys.
 */
export function leadForAgent(config: MatrixConfig, agentId: string | null | undefined): string | undefined {
  if (!agentId) return undefined;
  return sortedLeads(config).find(([, lead]) => lead.agentId === agentId)?.[0];
}

function sortedLeads(config: MatrixConfig): Array<[string, LeadConfig]> {
  return Object.entries(config.leads).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
