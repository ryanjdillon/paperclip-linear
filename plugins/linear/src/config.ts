import type { RoutingConfig } from "./routing.js";

/** A shared Paperclip secret reference, as stored in plugin config. */
export interface SecretRef {
  type: "secret_ref";
  secretId: string;
  version?: number;
}

/** One company's plugin configuration. */
export interface LinearConfig {
  /** The Linear workspace (organization) id this company is connected to. */
  linearOrganizationId: string;
  /** The Linear app's webhook signing secret. */
  webhookSecret: SecretRef;
  /** The Linear OAuth app's client id; with the secret it mints app tokens. */
  linearClientId: string;
  /** The Linear OAuth app's client secret. */
  linearClientSecret: SecretRef;
  /** `observe` logs what the plugin would do; `act` does it (ADR 0006). */
  mode: "observe" | "act";
  routing: RoutingConfig;
  /** Linear workflow state ids to move linked issues to; each is optional. */
  states: { started?: string; inReview?: string; done?: string };
  /** Whether a finished Paperclip task may move the Linear issue to `done`. */
  closeOnDone: boolean;
  /** Base URL of the Paperclip UI, for links back from Linear; optional. */
  paperclipUrl?: string;
  /**
   * Mirror Paperclip issues assigned to the owner into Linear (ADR 0009).
   * Absent means off, so a config without it behaves as before.
   */
  ownerQueue?: OwnerQueueConfig;
  /**
   * Linear teams that agents may file issues in with a `linear:<TEAM>`
   * label (ADR 0010), by upper-case team key. Absent means off.
   */
  mirrorTeams?: Record<string, MirrorTeamConfig>;
}

/** One Linear team that agents may file issues in. */
export interface MirrorTeamConfig {
  /** The Linear team id. */
  teamId: string;
  /** A Linear label id to put on each issue; optional. */
  labelId?: string;
  /** A Linear label name, found in the team or the workspace; use it or labelId, not both. */
  labelName?: string;
}

/** Where owner items go in Linear, and who the owner is on each side. */
export interface OwnerQueueConfig {
  /** The Linear team the owner items are created in. */
  teamId: string;
  /** The owner's Linear user id; each owner item is assigned to this user. */
  assigneeLinearUserId: string;
  /** A Linear label id to put on each owner item; optional. */
  labelId?: string;
  /** A Linear label name, found in the team or the workspace; use it or labelId, not both. */
  labelName?: string;
  /**
   * The owner's Paperclip user id. Only issues assigned to this user are
   * owner items, so issues of other people never go to the owner's Linear.
   */
  paperclipUserId: string;
  /**
   * Paperclip actor ids whose comments on an owner item are the owner's
   * answers, for example a relay that answers for the owner. A person's
   * comment is an answer without this list. Empty by default.
   */
  answerActorIds?: string[];
}

/**
 * A Paperclip secret id. The server validates a secret-ref field against the
 * binding's secret id, so this pattern refuses a plaintext secret in the field.
 */
const secretIdPattern = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

/** JSON Schema shown to the operator in Paperclip's plugin settings. */
export const configSchema = {
  type: "object",
  required: ["linearOrganizationId", "webhookSecret", "linearClientId", "linearClientSecret"],
  properties: {
    linearOrganizationId: { type: "string", title: "Linear workspace id" },
    webhookSecret: {
      type: "string",
      title: "Linear webhook signing secret",
      format: "secret-ref",
      pattern: secretIdPattern,
    },
    linearClientId: { type: "string", title: "Linear OAuth app client id" },
    linearClientSecret: {
      type: "string",
      title: "Linear OAuth app client secret",
      format: "secret-ref",
      pattern: secretIdPattern,
    },
    mode: { type: "string", enum: ["observe", "act"], default: "observe", title: "Mode" },
    states: {
      type: "object",
      title: "Linear workflow states",
      description: "State ids linked issues move to; leave empty to never move them",
      properties: { started: { type: "string" }, inReview: { type: "string" }, done: { type: "string" } },
    },
    closeOnDone: { type: "boolean", default: false, title: "Move to done when the Paperclip task is done" },
    paperclipUrl: { type: "string", title: "Paperclip URL for links from Linear", format: "uri" },
    ownerQueue: {
      type: "object",
      title: "Owner queue",
      description: "Mirror Paperclip issues assigned to the owner into Linear; leave empty to turn off",
      // No `required` here: an empty section turns the queue off, and
      // parseConfig asks for the fields once any field is set.
      properties: {
        teamId: { type: "string", title: "Linear team id for owner items (required)" },
        assigneeLinearUserId: { type: "string", title: "The owner's Linear user id (required)" },
        paperclipUserId: { type: "string", title: "The owner's Paperclip user id (required)" },
        labelId: { type: "string", title: "Linear label id for owner items" },
        labelName: { type: "string", title: "Linear label name for owner items (or labelId)" },
        answerActorIds: {
          type: "array",
          items: { type: "string" },
          title: "Actor ids whose comments are the owner's answers",
          description: "Paperclip actor ids (for example a relay) whose comments on an owner item go to Linear as the owner's answer",
        },
      },
    },
    mirrorTeams: {
      type: "object",
      title: "Teams for agent issues",
      description: "Team key (as in a linear:<TEAM> label) to the Linear team that agents may file issues in; leave empty to turn off",
      additionalProperties: {
        type: "object",
        required: ["teamId"],
        properties: {
          teamId: { type: "string", title: "Linear team id" },
          labelId: { type: "string", title: "Linear label id" },
          labelName: { type: "string", title: "Linear label name (or labelId)" },
        },
      },
    },
    routing: {
      type: "object",
      title: "Routing",
      properties: {
        leads: {
          type: "object",
          description: "Lead agents by name, used by `lead:<name>` labels",
          additionalProperties: {
            type: "object",
            required: ["paperclipProjectId", "agentId"],
            properties: { paperclipProjectId: { type: "string" }, agentId: { type: "string" } },
          },
        },
        projects: {
          type: "object",
          description: "Linear project id to lead name",
          additionalProperties: { type: "string" },
        },
      },
    },
  },
} as const;

/** Parse stored config; returns the problems instead of throwing. */
export function parseConfig(raw: Record<string, unknown>): { config: LinearConfig } | { problems: string[] } {
  const problems: string[] = [];
  const org = raw.linearOrganizationId;
  if (typeof org !== "string" || org.trim() === "") problems.push("linearOrganizationId is required");
  const secret = raw.webhookSecret as Partial<SecretRef> | undefined;
  if (!secret || secret.type !== "secret_ref" || typeof secret.secretId !== "string") {
    problems.push("webhookSecret must be a secret reference");
  }
  const clientId = raw.linearClientId;
  if (typeof clientId !== "string" || clientId.trim() === "") problems.push("linearClientId is required");
  const clientSecret = raw.linearClientSecret as Partial<SecretRef> | undefined;
  if (!clientSecret || clientSecret.type !== "secret_ref" || typeof clientSecret.secretId !== "string") {
    problems.push("linearClientSecret must be a secret reference");
  }
  const mode = raw.mode ?? "observe";
  if (mode !== "observe" && mode !== "act") problems.push("mode must be observe or act");
  const routing = (raw.routing ?? {}) as Partial<RoutingConfig>;
  const leads = routing.leads ?? {};
  const projects = routing.projects ?? {};
  for (const [name, lead] of Object.entries(leads)) {
    if (name !== name.toLowerCase()) problems.push(`lead name ${name} must be lowercase`);
    if (typeof lead?.paperclipProjectId !== "string" || typeof lead?.agentId !== "string") {
      problems.push(`lead ${name} needs paperclipProjectId and agentId`);
    }
  }
  for (const [project, name] of Object.entries(projects)) {
    if (!(name in leads)) problems.push(`project ${project} routes to unknown lead ${name}`);
  }
  const states = (raw.states ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(states)) {
    if (!["started", "inReview", "done"].includes(key)) problems.push(`states.${key} is not a known state`);
    else if (typeof value !== "string") problems.push(`states.${key} must be a state id`);
  }
  const closeOnDone = raw.closeOnDone ?? false;
  if (typeof closeOnDone !== "boolean") problems.push("closeOnDone must be true or false");
  if (closeOnDone === true && typeof states.done !== "string") problems.push("closeOnDone needs states.done");
  const paperclipUrl = raw.paperclipUrl;
  if (paperclipUrl !== undefined && (typeof paperclipUrl !== "string" || !/^https?:\/\//.test(paperclipUrl))) {
    problems.push("paperclipUrl must be an http(s) URL");
  }
  const ownerQueue = parseOwnerQueue(raw.ownerQueue, problems);
  const mirrorTeams = parseMirrorTeams(raw.mirrorTeams, problems);
  if (problems.length > 0) return { problems };
  return {
    config: {
      linearOrganizationId: (org as string).trim(),
      webhookSecret: secret as SecretRef,
      linearClientId: (clientId as string).trim(),
      linearClientSecret: clientSecret as SecretRef,
      mode: mode as LinearConfig["mode"],
      routing: { leads, projects },
      states: states as LinearConfig["states"],
      closeOnDone: closeOnDone as boolean,
      ...(typeof paperclipUrl === "string" ? { paperclipUrl } : {}),
      ...(ownerQueue ? { ownerQueue } : {}),
      ...(mirrorTeams ? { mirrorTeams } : {}),
    },
  };
}

const OWNER_QUEUE_KEYS = ["teamId", "assigneeLinearUserId", "labelId", "labelName", "paperclipUserId", "answerActorIds"];

/**
 * Parse `ownerQueue`. An absent value or an empty object turns the owner
 * queue off: the operator form can save an empty object for an empty section.
 */
function parseOwnerQueue(value: unknown, problems: string[]): OwnerQueueConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("ownerQueue must be an object");
    return undefined;
  }
  // The operator form saves an empty list for an empty field; it counts as unset.
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0),
  );
  if (entries.length === 0) return undefined;
  const queue = Object.fromEntries(entries);
  const before = problems.length;
  for (const key of Object.keys(queue)) {
    if (!OWNER_QUEUE_KEYS.includes(key)) problems.push(`ownerQueue.${key} is not a known field`);
    else if (key === "answerActorIds") {
      const ids = queue[key];
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || id.trim() === "")) {
        problems.push("ownerQueue.answerActorIds must be a list of non-empty strings");
      }
    } else if (typeof queue[key] !== "string" || queue[key].trim() === "") problems.push(`ownerQueue.${key} must be a non-empty string`);
  }
  if (queue.teamId === undefined) problems.push("ownerQueue.teamId is required");
  if (queue.assigneeLinearUserId === undefined) problems.push("ownerQueue.assigneeLinearUserId is required");
  if (queue.paperclipUserId === undefined) problems.push("ownerQueue.paperclipUserId is required");
  if (queue.labelId !== undefined && queue.labelName !== undefined) problems.push("ownerQueue needs labelId or labelName, not both");
  if (problems.length > before) return undefined;
  const trimmed = Object.fromEntries(
    Object.entries(queue).map(([k, v]) => [k, Array.isArray(v) ? [...new Set(v.map((id: string) => id.trim()))] : (v as string).trim()]),
  );
  return trimmed as unknown as OwnerQueueConfig;
}

const MIRROR_TEAM_KEYS = ["teamId", "labelId", "labelName"];

/**
 * Parse `mirrorTeams`. Keys are team keys, compared in upper case; a key
 * is letters and digits, as Linear team keys are. An absent value or an
 * empty object turns the team rule off.
 */
function parseMirrorTeams(value: unknown, problems: string[]): Record<string, MirrorTeamConfig> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("mirrorTeams must be an object");
    return undefined;
  }
  const before = problems.length;
  const teams: Record<string, MirrorTeamConfig> = {};
  for (const [rawKey, team] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]*$/.test(key)) {
      problems.push(`mirrorTeams key ${rawKey} must be letters and digits, starting with a letter`);
      continue;
    }
    if (key in teams) {
      problems.push(`mirrorTeams has ${key} more than once`);
      continue;
    }
    if (typeof team !== "object" || team === null || Array.isArray(team)) {
      problems.push(`mirrorTeams.${rawKey} must be an object`);
      continue;
    }
    const fields = Object.fromEntries(Object.entries(team as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== ""));
    for (const field of Object.keys(fields)) {
      if (!MIRROR_TEAM_KEYS.includes(field)) problems.push(`mirrorTeams.${rawKey}.${field} is not a known field`);
      else if (typeof fields[field] !== "string" || (fields[field] as string).trim() === "") {
        problems.push(`mirrorTeams.${rawKey}.${field} must be a non-empty string`);
      }
    }
    if (fields.teamId === undefined) problems.push(`mirrorTeams.${rawKey}.teamId is required`);
    if (fields.labelId !== undefined && fields.labelName !== undefined) problems.push(`mirrorTeams.${rawKey} needs labelId or labelName, not both`);
    teams[key] = Object.fromEntries(
      Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]),
    ) as unknown as MirrorTeamConfig;
  }
  if (problems.length > before || Object.keys(teams).length === 0) return undefined;
  return teams;
}

/** Instance state key mapping a Linear workspace to the Paperclip company configured for it. */
export function organizationKey(organizationId: string) {
  return { scopeKind: "instance", stateKey: `linear-org:${organizationId}` } as const;
}
