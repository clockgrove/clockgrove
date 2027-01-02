import { ContractDecodeError } from "@clockgrove/contracts";

export function object(
  input: unknown,
  required: readonly string[],
  path: string,
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    fail(path, "expected a JSON object");
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null)
    fail(path, "expected a plain JSON object");
  const fields = Object.getOwnPropertyDescriptors(input);
  for (const key of Reflect.ownKeys(fields)) {
    if (typeof key !== "string" || ![...required, ...optional].includes(key))
      fail(path, "unknown field");
    if (!("value" in fields[key]!)) fail(`${path}.${key}`, "accessors are not JSON data");
    if (fields[key]!.value === undefined) fail(`${path}.${key}`, "undefined is not JSON data");
  }
  for (const key of required)
    if (!Object.hasOwn(fields, key)) fail(`${path}.${key}`, "missing field");
  return input as Record<string, unknown>;
}

export function list<T>(
  input: unknown,
  path: string,
  decode: (input: unknown, path: string) => T,
  limit = 10_000,
): readonly T[] {
  if (!Array.isArray(input) || input.length > limit)
    fail(path, `expected an array with at most ${limit} entries`);
  return Array.from(input, (value: unknown, index: number) => decode(value, `${path}[${index}]`));
}

export function text(input: unknown, path: string): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 512)
    fail(path, "expected a nonempty string of at most 512 characters");
  return input;
}

export function integer(input: unknown, path: string): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || Object.is(input, -0))
    fail(path, "expected a safe integer");
  return input;
}

export function decimal(input: unknown, path: string): bigint {
  if (typeof input !== "string" || input.length > 256 || !/^(?:0|-?[1-9][0-9]*)$/u.test(input))
    fail(path, "expected a canonical decimal string");
  return BigInt(input);
}

export function version(input: Record<string, unknown>, path: string): void {
  if (input.schemaVersion !== 1) fail(`${path}.schemaVersion`, "unsupported schema version");
}

export function fail(path: string, message: string): never {
  throw new ContractDecodeError(path, message);
}
