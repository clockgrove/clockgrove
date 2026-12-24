import { fail } from "../errors.js";
import { nonNegativeInteger, text } from "../validation/shape.js";

export const code = "INVALID_POLICY";

/** The longest line a player or a character reads or says in a game. */
export const LINE_LIMIT = 500;

export function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(code, path, "expected an array");
  return value;
}

export function reference(value: unknown, path: string, ids: ReadonlySet<string>) {
  const id = text(value, path, code);
  if (!ids.has(id)) fail(code, path, "unknown game reference");
  return id;
}

export function positive(value: unknown, path: string) {
  const n = nonNegativeInteger(value, path, code);
  if (!n) fail(code, path, "expected a positive integer");
  return n;
}

export function bounded(value: unknown, path: string, limit: number) {
  const line = text(value, path, code);
  if (line.length > limit) fail(code, path, `expected at most ${limit} characters`);
  return line;
}
