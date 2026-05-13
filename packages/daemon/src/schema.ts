/**
 * Schema validation against the official Microsoft Power Apps source YAML
 * schema (pa-yaml v3.0). Catches structural errors that the in-house Power
 * Fx validator does not — wrong types, unknown properties, missing required
 * fields.
 *
 * The schema is bundled at build time from
 *   https://github.com/microsoft/PowerApps-Tooling/blob/master/schemas/pa-yaml/v3.0/pa.schema.yaml
 * and compiled once on first use.
 */
import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import schema from "./schema/pa.schema.json" with { type: "json" };

export interface SchemaIssue {
  path: string;
  message: string;
  /** The schema keyword that failed (e.g. "additionalProperties"). */
  keyword: string;
  /** When `additionalProperties` fails, the offending key name. */
  unexpectedProperty?: string;
}

export interface SchemaValidationResult {
  ok: boolean;
  issues: SchemaIssue[];
}

let cached: ValidateFunction | null = null;

function getValidator(): ValidateFunction {
  if (cached) return cached;
  // The schema declares draft-07; Ajv 8's default supports it.
  const AjvCtor = (Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv;
  const ajv = new AjvCtor({
    allErrors: true,
    strict: false,
    validateFormats: false,
  });
  const addFmt = (addFormats as unknown as { default?: typeof addFormats }).default ?? addFormats;
  addFmt(ajv);
  cached = ajv.compile(schema);
  return cached;
}

export function validateAgainstSchema(doc: unknown): SchemaValidationResult {
  const validate = getValidator();
  const ok = validate(doc) === true;
  if (ok) return { ok: true, issues: [] };
  const errors = (validate.errors ?? []) as ErrorObject[];
  return {
    ok: false,
    issues: errors.map(formatIssue).filter((i): i is SchemaIssue => i !== null),
  };
}

function formatIssue(err: ErrorObject): SchemaIssue | null {
  // Ajv reports oneOf/anyOf failures as a parent + many child errors. Skip
  // the noisy ones; the leaf error usually tells the user enough.
  if (err.keyword === "if" || err.keyword === "then" || err.keyword === "else")
    return null;

  const path = err.instancePath || "/";
  let message = err.message ?? "validation failed";
  let unexpectedProperty: string | undefined;
  if (err.keyword === "additionalProperties") {
    const params = err.params as { additionalProperty?: string };
    unexpectedProperty = params.additionalProperty;
    message = unexpectedProperty
      ? `unknown property '${unexpectedProperty}'`
      : message;
  }
  if (err.keyword === "required") {
    const params = err.params as { missingProperty?: string };
    if (params.missingProperty) {
      message = `missing required property '${params.missingProperty}'`;
    }
  }
  return {
    path,
    message,
    keyword: err.keyword,
    unexpectedProperty,
  };
}
