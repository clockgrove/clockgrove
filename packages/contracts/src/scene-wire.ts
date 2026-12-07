import { ContractDecodeError } from "./validation.js";

interface WireIssue {
  readonly keyword: string;
  readonly instancePath: string;
  readonly params: Readonly<{ missingProperty?: string; additionalProperty?: string }>;
}

export interface WireValidator {
  (value: unknown): boolean;
  readonly errors?: readonly WireIssue[] | null;
}

/** Adapts a compiled wire validator to the public contract error surface without echoing input. */
export function decodeSceneWire<T>(validate: WireValidator, value: unknown, path: string): T {
  if (validate(value)) return value as T;
  const issue = validate.errors?.[0];
  if (issue?.keyword === "required" && issue.params.missingProperty !== undefined)
    throw new ContractDecodeError(`${path}.${issue.params.missingProperty}`, "missing field");
  if (issue?.keyword === "additionalProperties" && issue.params.additionalProperty !== undefined)
    throw new ContractDecodeError(`${path}.${issue.params.additionalProperty}`, "unknown field");
  const field = issue?.instancePath.slice(1);
  throw new ContractDecodeError(field ? `${path}.${field}` : path, "invalid scene wire value");
}

/** Converts a single known SDK decimal without changing unrelated fields or the published schema. */
export function decimalFieldForWire(value: unknown, field: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const decimal = (value as Record<string, unknown>)[field];
  return typeof decimal === "bigint" ? { ...value, [field]: decimal.toString() } : value;
}

export function wireValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(wireValue);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wireValue(item)]));
  return value;
}
