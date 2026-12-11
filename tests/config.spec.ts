import { envBindingSecretRefSchema } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { configSchema, parseConfig } from "../src/config.js";

const webhookSecretId = "11111111-1111-4111-8111-111111111111";
const clientSecretId = "22222222-2222-4222-8222-222222222222";

/** Config as nix-config's reconcile posts it: bindings with no version. */
const stored = {
  linearOrganizationId: "linear-org-1",
  webhookSecret: { type: "secret_ref", secretId: webhookSecretId },
  linearClientId: "client-1",
  linearClientSecret: { type: "secret_ref", secretId: clientSecretId, version: 2 },
  mode: "observe",
};

type Schema = { type?: string; format?: string; pattern?: string; properties?: Record<string, Schema> };

/**
 * A copy of Paperclip server v2026.1117.0
 * server/src/services/plugin-config-validator.ts, secretRefsAsIds. It omits
 * the walk into allOf, anyOf, oneOf and arrays, which configSchema does not use.
 *
 * The server puts the secret id in place of each binding in a
 * `format: "secret-ref"` field before it validates the config. It replaces a
 * binding only when its own envBindingSecretRefSchema accepts it.
 */
function secretRefsAsIds(value: unknown, schema: Schema): unknown {
  if (schema.format === "secret-ref") {
    const binding = envBindingSecretRefSchema.safeParse(value);
    if (binding.success) return binding.data.secretId;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && schema.properties) {
    const record = { ...(value as Record<string, unknown>) };
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (key in record) record[key] = secretRefsAsIds(record[key], propertySchema);
    }
    return record;
  }
  return value;
}

/** The `type` and `pattern` problems of each top-level property, as Ajv reports them. */
function problems(config: Record<string, unknown>): string[] {
  const validated = secretRefsAsIds(config, configSchema as Schema) as Record<string, unknown>;
  const found: string[] = [];
  for (const [key, propertySchema] of Object.entries(configSchema.properties as Record<string, Schema>)) {
    if (!(key in validated)) continue;
    const value = validated[key];
    if (propertySchema.type !== undefined && jsonType(value) !== propertySchema.type) {
      found.push(`${key} must be ${propertySchema.type}`);
    } else if (propertySchema.pattern !== undefined && !new RegExp(propertySchema.pattern, "u").test(String(value))) {
      found.push(`${key} must match pattern`);
    }
  }
  return found;
}

/** The JSON Schema type name of a value, as Ajv's `type` keyword sees it. */
function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

describe("configSchema", () => {
  // The repo has no Ajv dependency, so these tests check the `type` and
  // `pattern` keywords of each top-level property by hand. The server rejected
  // a config with "must be object" when the secret-ref fields were objects.
  it("accepts the secret ids the server validates in place of the bindings", () => {
    const validated = secretRefsAsIds(stored, configSchema as Schema) as Record<string, unknown>;
    expect(validated.webhookSecret).toBe(webhookSecretId);
    expect(validated.linearClientSecret).toBe(clientSecretId);
    expect(problems(stored)).toEqual([]);
  });

  it("refuses a plaintext secret in a secret-ref field", () => {
    expect(problems({ ...stored, webhookSecret: "lin_wh_plain" })).toEqual(["webhookSecret must match pattern"]);
  });

  it("declares every secret-ref field as a string", () => {
    const secretRefs = Object.entries(configSchema.properties as Record<string, Schema>).filter(
      ([, propertySchema]) => propertySchema.format === "secret-ref",
    );
    expect(secretRefs.map(([key, propertySchema]) => [key, propertySchema.type])).toEqual([
      ["webhookSecret", "string"],
      ["linearClientSecret", "string"],
    ]);
  });
});

describe("parseConfig", () => {
  it("accepts the stored binding objects, with or without a version", () => {
    const result = parseConfig(stored);
    expect(result).toMatchObject({
      config: {
        webhookSecret: { type: "secret_ref", secretId: webhookSecretId },
        linearClientSecret: { type: "secret_ref", secretId: clientSecretId, version: 2 },
      },
    });
  });

  it("rejects a bare secret id in place of a binding", () => {
    expect(parseConfig({ ...stored, webhookSecret: webhookSecretId })).toEqual({
      problems: ["webhookSecret must be a secret reference"],
    });
  });
});

describe("ownerQueue.answerActorIds", () => {
  const queue = { teamId: "t", assigneeLinearUserId: "u", paperclipUserId: "p" };

  it("is optional, and an empty list counts as unset", () => {
    const plain = parseConfig({ ...stored, ownerQueue: queue });
    expect("config" in plain && plain.config.ownerQueue?.answerActorIds).toBeFalsy();
    const empty = parseConfig({ ...stored, ownerQueue: { ...queue, answerActorIds: [] } });
    expect("config" in empty && empty.config.ownerQueue?.answerActorIds).toBeFalsy();
    expect(parseConfig({ ...stored, ownerQueue: { answerActorIds: [] } })).toEqual({ config: expect.not.objectContaining({ ownerQueue: expect.anything() }) });
  });

  it("keeps a list of ids, trimmed and without repeats", () => {
    const result = parseConfig({ ...stored, ownerQueue: { ...queue, answerActorIds: [" relay-1 ", "relay-1", "relay-2"] } });
    expect("config" in result && result.config.ownerQueue?.answerActorIds).toEqual(["relay-1", "relay-2"]);
  });

  it("refuses a value that is not a list of non-empty strings", () => {
    for (const answerActorIds of ["relay-1", [""], [1]]) {
      expect(parseConfig({ ...stored, ownerQueue: { ...queue, answerActorIds } })).toEqual({
        problems: ["ownerQueue.answerActorIds must be a list of non-empty strings"],
      });
    }
  });
});
