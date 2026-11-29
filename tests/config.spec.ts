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

type Schema = { type?: string; format?: string; properties?: Record<string, Schema> };

/**
 * Paperclip server v2026.1117.0 (plugin-config-validator.ts, secretRefsAsIds)
 * puts the secret id in place of each binding in a `format: "secret-ref"` field
 * before it validates the config. A binding is replaced only when the server's
 * own envBindingSecretRefSchema accepts it.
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

/** The JSON Schema type name of a value, as Ajv's `type` keyword sees it. */
function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

describe("configSchema", () => {
  // The repo has no Ajv dependency, so this test checks the `type` keyword of
  // each top-level property by hand. That is the keyword the server rejected
  // with "must be object" when the secret-ref fields were declared as objects.
  it("matches the secret ids the server validates in place of the bindings (types checked by hand, no Ajv in the repo)", () => {
    const validated = secretRefsAsIds(stored, configSchema as Schema) as Record<string, unknown>;
    expect(validated.webhookSecret).toBe(webhookSecretId);
    expect(validated.linearClientSecret).toBe(clientSecretId);
    for (const [key, propertySchema] of Object.entries(configSchema.properties as Record<string, Schema>)) {
      if (!(key in validated) || propertySchema.type === undefined) continue;
      expect({ key, type: jsonType(validated[key]) }).toEqual({ key, type: propertySchema.type });
    }
  });

  it("declares every secret-ref field as a string", () => {
    for (const [key, propertySchema] of Object.entries(configSchema.properties as Record<string, Schema>)) {
      if (propertySchema.format === "secret-ref") expect({ key, type: propertySchema.type }).toEqual({ key, type: "string" });
    }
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
