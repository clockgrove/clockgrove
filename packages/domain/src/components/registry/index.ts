// package-export: *

import type {
  PartitionId,
  PrivacyCeiling,
  SimTimeMs,
  TenantId,
  TimelineId,
  WorldId,
  WorldObjectId,
} from "@clockgrove/contracts";
import type { ZodType } from "zod";
import { DomainValidationError } from "../../actor-process.js";
import { refuse } from "../../faults.js";
import type { SpatialFrame } from "../../spatial.js";

export interface DefinitionRef {
  readonly id: string;
  readonly version: number;
}
export interface DomainIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}
export type AccessPolicy = PrivacyCeiling;
export interface ComponentValidationContext {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly objectId: WorldObjectId;
  readonly partitionId?: PartitionId;
  readonly simulationTime: SimTimeMs;
  readonly spatialFrames: readonly SpatialFrame[];
  readonly expectedArchetype: DefinitionRef;
  readonly expectedTraits: readonly DefinitionRef[];
}
export interface ComponentSnapshot<T = unknown> {
  readonly type: string;
  readonly version: number;
  readonly state: T;
}
export type ComponentMap = Readonly<Record<string, ComponentSnapshot>>;
export interface CanonicalCodec<T> {
  encode(value: T): string;
  decode(canonical: string): T;
}
export interface ComponentRegistration<T> {
  readonly type: string;
  readonly version: number;
  readonly schema: ZodType<T>;
  readonly canonicalCodec: CanonicalCodec<T>;
  validateState(value: T, context: ComponentValidationContext): DomainIssue[];
  redact(value: T, access: AccessPolicy): unknown;
}
export class CompositionError extends DomainValidationError {
  constructor(
    readonly code: string,
    path: string,
    message: string,
  ) {
    super(path, message);
    this.name = "CompositionError";
    this.message = message;
  }
}
export function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function fail(path: string, message: string): never {
  throw new CompositionError("INVALID_STATE", path, message);
}

// Outputs of immutableCopy: deep-frozen canonical plain data that copies to an equal value.
const canonicalCopies = new WeakSet<object>();
const serializedCopies = new WeakMap<object, string>();

/** Whether an array's own property names are exactly its indices, in order, and `length`. */
function denseIndices(names: readonly string[], length: number): boolean {
  if (names.length !== length + 1 || names[length] !== "length") return false;
  for (let index = 0; index < length; index += 1) if (names[index] !== `${index}`) return false;
  return true;
}

/** Copies only canonical plain data. No caller-owned object is frozen. */
export function immutableCopy<T>(value: T, path = "value"): T {
  const ancestors = new Set<object>();
  function copy(input: unknown, current: string): unknown {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean" ||
      typeof input === "bigint"
    )
      return input;
    if (typeof input === "number") {
      if (!Number.isSafeInteger(input) || Object.is(input, -0))
        fail(current, "noncanonical number");
      return input;
    }
    if (typeof input !== "object") fail(current, "unsupported canonical value");
    if (canonicalCopies.has(input)) return input;
    if (ancestors.has(input)) fail(current, "cyclic value");
    const isArray = Array.isArray(input);
    if (!isArray) {
      const prototype = Object.getPrototypeOf(input);
      if (prototype !== Object.prototype && prototype !== null)
        fail(current, "expected plain data");
    }
    if (Object.getOwnPropertySymbols(input).length) fail(current, "symbol keys are unsupported");
    ancestors.add(input);
    const names = Object.getOwnPropertyNames(input);
    const keys = (isArray ? names.filter((key) => key !== "length") : names).sort(compareUtf16);
    const length = isArray ? input.length : 0;
    if (isArray && !denseIndices(names, length)) {
      if (
        keys.length !== length ||
        keys.some((key) => !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length)
      )
        fail(current, "expected dense array");
    }
    const items: unknown[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
      if (!("value" in descriptor) || !descriptor.enumerable)
        fail(`${current}.${key}`, "expected enumerable data property");
      const item: unknown = descriptor.value;
      items.push(
        item === null ||
          typeof item === "string" ||
          typeof item === "boolean" ||
          typeof item === "bigint"
          ? item
          : copy(item, `${current}.${key}`),
      );
    }
    let output: Record<string, unknown> | unknown[];
    if (isArray) {
      output = new Array(keys.length);
      for (const [index, key] of keys.entries()) output[Number(key)] = items[index];
    } else output = Object.fromEntries(keys.map((key, index) => [key, items[index]]));
    ancestors.delete(input);
    Object.freeze(output);
    canonicalCopies.add(output);
    return output;
  }
  return copy(value, path) as T;
}

// Every node has an explicit tag, so ordinary strings and bigint text never collide.
function node(value: unknown): unknown {
  if (value === null) return ["null"];
  if (Array.isArray(value)) return ["array", value.map(node)];
  if (typeof value === "object")
    return [
      "object",
      Object.keys(value)
        .sort(compareUtf16)
        .map((key) => [key, node((value as Record<string, unknown>)[key])]),
    ];
  return [typeof value, typeof value === "bigint" ? value.toString() : value];
}
export function canonicalSerialize(value: unknown): string {
  const copy = immutableCopy(value);
  if (copy === null || typeof copy !== "object")
    return JSON.stringify({ version: 1, value: node(copy) });
  let serialized = serializedCopies.get(copy);
  if (serialized === undefined) {
    serialized = JSON.stringify({ version: 1, value: node(copy) });
    serializedCopies.set(copy, serialized);
  }
  return serialized;
}
function restore(value: unknown): unknown {
  if (!Array.isArray(value)) fail("canonical", "invalid canonical node");
  const [tag, data] = value;
  if (tag === "null" && value.length === 1) return null;
  if (value.length !== 2) fail("canonical", "invalid canonical node");
  if (tag === "bigint" && typeof data === "string" && /^(0|-?[1-9][0-9]*)$/.test(data))
    return BigInt(data);
  if (
    (tag === "string" && typeof data === "string") ||
    (tag === "boolean" && typeof data === "boolean") ||
    (tag === "number" && typeof data === "number")
  )
    return data;
  if (tag === "array" && Array.isArray(data)) return data.map(restore);
  if (tag === "object" && Array.isArray(data)) {
    const result: Record<string, unknown> = {};
    for (const pair of data) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "string" ||
        Object.hasOwn(result, pair[0])
      )
        fail("canonical", "invalid object entry");
      Object.defineProperty(result, pair[0], { value: restore(pair[1]), enumerable: true });
    }
    return result;
  }
  return fail("canonical", "invalid canonical tag");
}
export function decodeCanonicalValue(canonical: string): unknown {
  const input = JSON.parse(canonical) as { version?: unknown; value?: unknown };
  const decoded = restore(input.value);
  if (input.version !== 1 || canonicalSerialize(decoded) !== canonical)
    fail("canonical", "noncanonical value");
  return decoded;
}

export function createCanonicalCodec<T>(
  type: string,
  version: number,
  schema: ZodType<T>,
): CanonicalCodec<T> {
  return {
    encode(value) {
      const input = immutableCopy(value);
      const state = immutableCopy(schema.parse(input));
      if (canonicalSerialize(state) !== canonicalSerialize(input))
        fail("canonical", "schema must validate without transforming canonical state");
      return canonicalSerialize({ type, version, state });
    },
    decode(canonical) {
      try {
        const decoded = decodeCanonicalValue(canonical) as ComponentSnapshot;
        if (decoded.type !== type || decoded.version !== version)
          fail("canonical", "noncanonical component encoding");
        const state = immutableCopy(schema.parse(immutableCopy(decoded.state)));
        if (canonicalSerialize(state) !== canonicalSerialize(decoded.state))
          fail("canonical", "schema must validate without transforming canonical state");
        return state;
      } catch {
        return fail("canonical", "invalid canonical component encoding");
      }
    },
  };
}

/** Refuses a component's state with every issue in it, if there is any. */
function refuseState(issues: readonly DomainIssue[], path: string): void {
  const sorted = [...issues].sort(
    (a, b) =>
      compareUtf16(a.path, b.path) ||
      compareUtf16(a.code, b.code) ||
      compareUtf16(a.message, b.message),
  );
  refuse(
    sorted.map(
      ({ code, path: at, message }) =>
        new CompositionError(code, `${path}.state${at ? `.${at}` : ""}`, message),
    ),
  );
}

export function createComponentRegistry(initial: readonly ComponentRegistration<unknown>[] = []) {
  const entries = new Map<string, ComponentRegistration<unknown>>();
  function lookup(
    type: string,
    version: number,
    path = "component",
  ): ComponentRegistration<unknown> {
    const registration = entries.get(type);
    if (!registration)
      throw new CompositionError(
        "UNKNOWN_COMPONENT_TYPE",
        `${path}.type`,
        "unknown component type",
      );
    if (registration.version !== version)
      throw new CompositionError(
        "UNKNOWN_COMPONENT_VERSION",
        `${path}.version`,
        "unknown component version",
      );
    return registration;
  }
  function register<T>(registration: ComponentRegistration<T>): void {
    if (
      typeof registration.type !== "string" ||
      !registration.type ||
      registration.type.trim() !== registration.type ||
      !Number.isSafeInteger(registration.version) ||
      registration.version < 1
    )
      fail("registration", "explicit type and positive version required");
    const existing = entries.get(registration.type);
    if (existing)
      throw new CompositionError(
        "DUPLICATE_REGISTRATION",
        existing.version === registration.version ? "registration.version" : "registration.type",
        existing.version === registration.version
          ? "duplicate component registration"
          : "component type is already registered at another version",
      );
    entries.set(
      registration.type,
      Object.freeze({
        ...registration,
        canonicalCodec: Object.freeze({
          encode: registration.canonicalCodec.encode.bind(registration.canonicalCodec),
          decode: registration.canonicalCodec.decode.bind(registration.canonicalCodec),
        }),
      }) as unknown as ComponentRegistration<unknown>,
    );
  }
  function validate(
    snapshot: ComponentSnapshot,
    context: ComponentValidationContext,
    path = "component",
  ): ComponentSnapshot {
    const input = immutableCopy(snapshot, path);
    if (
      input === null ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).sort(compareUtf16).join(",") !== "state,type,version"
    )
      fail(path, "expected component snapshot");
    if (
      typeof input.type !== "string" ||
      input.type.length === 0 ||
      input.type.trim() !== input.type
    )
      fail(`${path}.type`, "expected nonempty component type without outer whitespace");
    if (!Number.isSafeInteger(input.version) || input.version < 1)
      fail(`${path}.version`, "expected positive safe-integer component version");
    const registration = lookup(input.type, input.version, path);
    try {
      const parsed = registration.schema.safeParse(immutableCopy(input.state, `${path}.state`));
      if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => ({
          code: "INVALID_STATE",
          path: issue.path.map(String).join("."),
          message: issue.message,
        }));
        refuseState(issues, path);
      }
      const state = immutableCopy(parsed.data, `${path}.state`);
      if (canonicalSerialize(state) !== canonicalSerialize(input.state))
        fail(`${path}.state`, "schema must validate without transforming canonical state");
      refuseState(registration.validateState(state, immutableCopy(context)), path);
      return immutableCopy({ type: input.type, version: input.version, state });
    } catch (error) {
      if (error instanceof CompositionError) throw error;
      return fail(`${path}.state`, "component validation failed");
    }
  }
  function encode(
    snapshot: ComponentSnapshot,
    context: ComponentValidationContext,
    path = "component",
  ): string {
    const valid = validate(snapshot, context, path);
    try {
      const codec = lookup(valid.type, valid.version, path).canonicalCodec;
      const canonical = codec.encode(valid.state);
      if (typeof canonical !== "string") fail(`${path}.state`, "expected canonical text");
      const decoded = immutableCopy(codec.decode(canonical));
      if (
        canonicalSerialize(decoded) !== canonicalSerialize(valid.state) ||
        codec.encode(decoded) !== canonical
      )
        fail(`${path}.state`, "component codec must preserve state exactly");
      return canonical;
    } catch {
      return fail(`${path}.state`, "component encoding failed");
    }
  }
  function decode(
    type: string,
    version: number,
    canonical: string,
    context: ComponentValidationContext,
    path = "component",
  ): ComponentSnapshot {
    const registration = lookup(type, version, path);
    let state: unknown;
    try {
      state = registration.canonicalCodec.decode(canonical);
      if (registration.canonicalCodec.encode(immutableCopy(state)) !== canonical)
        fail(`${path}.state`, "noncanonical component encoding");
    } catch {
      return fail(`${path}.state`, "component decoding failed");
    }
    const valid = validate({ type, version, state }, context, path);
    if (canonicalSerialize(valid.state) !== canonicalSerialize(state))
      fail(`${path}.state`, "canonical state cannot require schema transformation");
    return valid;
  }
  function redact(
    snapshot: ComponentSnapshot,
    context: ComponentValidationContext,
    access: AccessPolicy,
    path = "component",
  ): unknown {
    const valid = validate(snapshot, context, path);
    try {
      return immutableCopy(
        lookup(valid.type, valid.version, path).redact(valid.state, immutableCopy(access)),
      );
    } catch {
      return fail(`${path}.state`, "redaction failed");
    }
  }
  for (const registration of initial) register(registration);
  return Object.freeze({ register, lookup, validate, encode, decode, redact });
}
export type ComponentRegistry = ReturnType<typeof createComponentRegistry>;
