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
