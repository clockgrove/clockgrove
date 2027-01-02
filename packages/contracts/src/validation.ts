export class ContractDecodeError extends TypeError {
  /** The value's other faults, when its decoder reads on past the first. */
  also: readonly ContractDecodeError[] = [];
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "ContractDecodeError";
  }
}

/** Reads one part of a value; undefined when it is at fault and the rest is read on. */
export type Attempt = <T>(read: () => T) => T | undefined;
/** A value whose parts may each be left unread. */
type Partly<T> = { [Key in keyof T]: T[Key] | undefined };

/** Reads parts without reading on: the first fault stops the caller. */
export const stopAtFirst: Attempt = (read) => read();

interface Refusal<E> extends Error {
  readonly path: string;
  also: readonly E[];
}

/**
 * For one family of refusals, a reader that reads each part of a value on its own with `attempt`. It
 * throws the first fault as it is, with the others in its `also`, one for each path.
 */
export function collector<E extends Refusal<E>>(family: abstract new (...given: never[]) => E) {
  return <T>(read: (attempt: Attempt) => Partly<T>): T => {
    const faults: E[] = [];
    const attempt: Attempt = (part) => {
      try {
        return part();
      } catch (error) {
        if (error instanceof family) faults.push(error, ...error.also);
        // Reading on may trip over the value already refused, which says nothing new.
        else if (faults.length === 0) throw error;
        return undefined;
      }
    };
    const value = attempt(() => read(attempt));
    const [first] = faults;
    if (first === undefined) return value as T;
    const byPath = new Map<string, E>();
    for (const fault of faults) if (!byPath.has(fault.path)) byPath.set(fault.path, fault);
    first.also = [...byPath.values()].slice(1);
    throw first;
  };
}

export const together = collector(ContractDecodeError);

export function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ContractDecodeError(path, "expected an object");
  }
  return value as Record<string, unknown>;
}

export function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
  attempt: Attempt = stopAtFirst,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key))
      attempt(() => {
        throw new ContractDecodeError(`${path}.${key}`, "unknown field");
      });
  }
  for (const key of required) {
    if (!(key in value))
      attempt(() => {
        throw new ContractDecodeError(`${path}.${key}`, "missing field");
      });
  }
}

export function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ContractDecodeError(path, "expected a non-empty string");
  }
  return value;
}

export function integer(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value)) throw new ContractDecodeError(path, "expected a safe integer");
  return value as number;
}

export function nonNegativeInteger(value: unknown, path: string): number {
  const decoded = integer(value, path);
  if (decoded < 0) throw new ContractDecodeError(path, "expected a non-negative integer");
  return decoded;
}

export function bigintValue(value: unknown, path: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?(?:0|[1-9][0-9]*)$/u.test(value)) return BigInt(value);
  throw new ContractDecodeError(path, "expected a bigint or canonical decimal string");
}

export function literalVersion(value: unknown, expected: number, path: string): void {
  if (value !== expected) {
    throw new ContractDecodeError(path, `unsupported version; expected ${expected}`);
  }
}

export function optional<T>(
  owner: Record<string, unknown>,
  key: string,
  decode: (value: unknown, path: string) => T,
  path: string,
): T | undefined {
  if (!(key in owner)) return undefined;
  return decode(owner[key], `${path}.${key}`);
}

export function defined<T>(value: T | undefined, path: string): T {
  if (value === undefined) throw new ContractDecodeError(path, "missing field");
  return value;
}

export function array<T>(
  value: unknown,
  path: string,
  decode: (item: unknown, itemPath: string) => T,
): readonly T[] {
  if (!Array.isArray(value)) throw new ContractDecodeError(path, "expected an array");
  return Object.freeze(value.map((item, index) => decode(item, `${path}[${index}]`)));
}

/** `array`, refused with the faults of every item. */
export function each<T>(
  value: unknown,
  path: string,
  decode: (item: unknown, itemPath: string) => T,
): readonly T[] {
  return together<readonly T[]>((attempt) =>
    array(value, path, (item, at) => attempt(() => decode(item, at))),
  );
}

export function freeze<T extends object>(value: T): Readonly<T> {
  return Object.freeze(value);
}

export function literal<T extends string>(value: unknown, choices: readonly T[], path: string): T {
  for (const choice of choices) if (value === choice) return choice;
  throw new ContractDecodeError(path, "unsupported discriminator");
}

export function unsignedDecimal(value: unknown, path: string): bigint {
  const result = bigintValue(value, path);
  if (result < 0n || (typeof value === "string" && result.toString() !== value))
    throw new ContractDecodeError(path, "expected canonical unsigned decimal");
  return result;
}

/** An RFC 3339 UTC timestamp with a real calendar date, kept in its supplied representation. */
export function utcTimestamp(value: unknown, path: string): string {
  const text = string(value, path);
  const seconds = text.slice(0, 19);
  const instant = Date.parse(`${seconds}Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(text) ||
    Number.isNaN(instant) ||
    new Date(instant).toISOString().slice(0, 19) !== seconds
  )
    throw new ContractDecodeError(path, "expected an RFC 3339 UTC timestamp");
  return text;
}

/** A fixed-width key whose string order is the order of decoded `utcTimestamp` instants, to the nanosecond. */
export function utcInstantKey(timestamp: string): string {
  return `${timestamp.slice(0, 19)}${timestamp.slice(20, -1).padEnd(9, "0")}`;
}

/** A W3C trace-context `traceparent`: no invalid version and no all-zero trace or parent ID. */
export function w3cTraceparent(value: unknown, path: string): string {
  const text = string(value, path);
  if (!/^(?!ff)[0-9a-f]{2}-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/u.test(text))
    throw new ContractDecodeError(path, "expected a W3C traceparent");
  return text;
}
