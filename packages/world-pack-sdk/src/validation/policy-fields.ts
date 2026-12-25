import { fail } from "../errors.js";
import { text } from "./shape.js";

// What the declarations of a visitor policy read their fields with.

export function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail("INVALID_POLICY", path, "expected an array");
  return value;
}

export function unique(value: unknown, path: string, seen: Set<string>): string {
  const key = text(value, path, "INVALID_POLICY");
  if (seen.has(key)) fail("INVALID_POLICY", path, "duplicate visitor policy key");
  seen.add(key);
  return key;
}

export function actionList<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
): T[] {
  const entries = list(value, path);
  if (!entries.length) fail("INVALID_POLICY", path, "expected at least one action");
  const seen = new Set<string>();
  return entries.map((item, i) => {
    const at = `${path}[${i}]`;
    const name = unique(item, at, seen);
    const use = allowed.find((verb) => verb === name);
    if (!use) fail("INVALID_POLICY", at, "unknown action or action unavailable on this target");
    return use;
  });
}

export function flag(value: unknown, path: string) {
  if (typeof value !== "boolean") fail("INVALID_POLICY", path, "expected a boolean");
  return value;
}

export function roomList(value: unknown, path: string, rooms: ReadonlySet<string>) {
  const seen = new Set<string>();
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const id = unique(item, at, seen);
    if (!rooms.has(id)) fail("INVALID_POLICY", at, "expected an eligible visitor space");
    return id;
  });
}
