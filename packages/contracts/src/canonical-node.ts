/** A kernel canonical-encoding node: a tagged JSON array that preserves integer, bigint and key order. */
export type CanonicalNode = readonly unknown[];

export class CanonicalNodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalNodeError";
  }
}

/** The type-preserving JSON node stored in receipts and journal records. */
export function encodeCanonicalNode(value: unknown): readonly unknown[] {
  return encode(value, new Set());
}

/** The nodes of deep-frozen arrays and records, which values encoded with the same one share. */
export type SharedCanonicalNodes = WeakMap<object, readonly unknown[]>;

/** `encodeCanonicalNode(value)`, sharing the nodes of what was encoded with `shared` before. */
export function encodeSharedCanonicalNode(
  value: unknown,
  shared: SharedCanonicalNodes,
): readonly unknown[] {
  return encode(value, new Set(), shared);
}

/** Whether `value`, whose parts were just encoded, can never encode to another node. */
function isFixed(value: object, shared: SharedCanonicalNodes): boolean {
  return (
    Object.isFrozen(value) &&
    !(value instanceof Map || value instanceof Set) &&
    Object.values(value).every(
      (item) => item === null || typeof item !== "object" || shared.has(item),
    )
  );
}

function encode(
  value: unknown,
  ancestors: Set<object>,
  shared?: SharedCanonicalNodes,
): readonly unknown[] {
  if (shared === undefined || value === null || typeof value !== "object")
    return encodeOnce(value, ancestors, shared);
  const known = shared.get(value);
  if (known !== undefined) return known;
  const node = encodeOnce(value, ancestors, shared);
  if (isFixed(value, shared)) shared.set(value, node);
  return node;
}

function encodeOnce(
  value: unknown,
  ancestors: Set<object>,
  shared: SharedCanonicalNodes | undefined,
): readonly unknown[] {
  if (value === null) return ["null"];
  switch (typeof value) {
    case "boolean":
      return ["boolean", value];
    case "string":
      return ["string", value];
    case "bigint":
      return ["bigint", value.toString()];
    case "number":
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
        throw new TypeError("canonical numbers must be safe integers, excluding negative zero");
      }
      return ["integer", value.toString()];
    case "object":
      break;
    default:
      throw new TypeError(`unsupported canonical value: ${typeof value}`);
  }
  if (ancestors.has(value)) throw new TypeError("canonical values cannot contain cycles");
  ancestors.add(value);
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      const keys = Reflect.ownKeys(value);
      if (prototype !== Array.prototype || keys.length !== value.length + 1) {
        throw new TypeError("canonical arrays must be dense plain arrays without extra properties");
      }
      const items: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        items.push(encode(dataProperty(value, String(index)), ancestors, shared));
      }
      return ["array", items];
    }
    if (prototype === Map.prototype && value instanceof Map) {
      if (Reflect.ownKeys(value).length > 0) {
        throw new TypeError("canonical maps cannot have extra properties");
      }
      const entries = [...value.entries()].map(([key, item]: [unknown, unknown]) => {
        const encodedKey = encode(key, ancestors, shared);
        return {
          key: JSON.stringify(encodedKey),
          entry: [encodedKey, encode(item, ancestors, shared)],
        };
      });
      entries.sort((left, right) => compare(left.key, right.key));
      rejectDuplicates(
        entries.map(({ key }) => key),
        "map keys",
      );
      return ["map", entries.map(({ entry }) => entry)];
    }
    if (prototype === Set.prototype && value instanceof Set) {
      if (Reflect.ownKeys(value).length > 0) {
        throw new TypeError("canonical sets cannot have extra properties");
      }
      const entries = [...value.values()].map((item: unknown) => {
        const encoded = encode(item, ancestors, shared);
        return { key: JSON.stringify(encoded), encoded };
      });
      entries.sort((left, right) => compare(left.key, right.key));
      rejectDuplicates(
        entries.map(({ key }) => key),
        "set members",
      );
      return ["set", entries.map(({ encoded }) => encoded)];
    }
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("canonical records must be plain objects");
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string")) {
      throw new TypeError("canonical records cannot have symbol keys");
    }
    return [
      "record",
      (keys as string[])
        .sort(compare)
        .map((key) => [key, encode(dataProperty(value, key), ancestors, shared)]),
    ];
  } finally {
    ancestors.delete(value);
  }
}

/**
 * `JSON.stringify(encodeCanonicalNode(value))`, with identical checks and errors. Deep-frozen arrays
 * and records cannot change, so their text is remembered and shared by later encodings.
 */
export function encodeCanonicalNodeJson(value: unknown): string {
  return encodeJson(value, new Set());
}

/**
 * `encodeCanonicalNodeJson(node)` of a node `encodeCanonicalNode` made, which holds only arrays, strings
 * and booleans: a payload that carries a node is itself encoded, and its node needs no checks again.
 */
export function encodeCanonicalNodeOfNodeJson(node: CanonicalNode): string {
  let text = '["array",[';
  for (let index = 0; index < node.length; index += 1) {
    const item = node[index];
    if (index > 0) text += ",";
    if (typeof item === "string") text += `["string",${JSON.stringify(item)}]`;
    else if (typeof item === "boolean") text += item ? '["boolean",true]' : '["boolean",false]';
    else text += encodeCanonicalNodeOfNodeJson(item as CanonicalNode);
  }
  return `${text}]]`;
}

const frozenJson = new WeakMap<object, string>();

function settled(item: unknown): boolean {
  return item === null || typeof item !== "object" || frozenJson.has(item);
}

function encodeJson(value: unknown, ancestors: Set<object>): string {
  if (value === null) return '["null"]';
  switch (typeof value) {
    case "boolean":
      return value ? '["boolean",true]' : '["boolean",false]';
    case "string":
      return `["string",${JSON.stringify(value)}]`;
    case "bigint":
      return `["bigint","${value.toString()}"]`;
    case "number":
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
        throw new TypeError("canonical numbers must be safe integers, excluding negative zero");
      }
      return `["integer","${value.toString()}"]`;
    case "object":
      break;
    default:
      throw new TypeError(`unsupported canonical value: ${typeof value}`);
  }
  // Asked before any read, so remembered text is always the text of a value that cannot change.
  let cacheable = Object.isFrozen(value);
  const known = cacheable ? frozenJson.get(value) : undefined;
  if (known !== undefined) return known;
  if (ancestors.has(value)) throw new TypeError("canonical values cannot contain cycles");
  // Left there when a check throws: the whole encoding then ends.
  ancestors.add(value);
  let text: string;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
      throw new TypeError("canonical arrays must be dense plain arrays without extra properties");
    }
    text = '["array",[';
    for (let index = 0; index < value.length; index += 1) {
      const item = dataProperty(value, index);
      if (index > 0) text += ",";
      text += encodeJson(item, ancestors);
      if (cacheable && !settled(item)) cacheable = false;
    }
    text += "]]";
  } else if (prototype === Map.prototype && value instanceof Map) {
    cacheable = false;
    if (Reflect.ownKeys(value).length > 0) {
      throw new TypeError("canonical maps cannot have extra properties");
    }
    const entries = [...value.entries()].map(([key, item]: [unknown, unknown]) => {
      const encodedKey = encodeJson(key, ancestors);
      return { key: encodedKey, entry: `[${encodedKey},${encodeJson(item, ancestors)}]` };
    });
    entries.sort((left, right) => compare(left.key, right.key));
    rejectDuplicates(
      entries.map(({ key }) => key),
      "map keys",
    );
    text = `["map",[${entries.map(({ entry }) => entry).join(",")}]]`;
  } else if (prototype === Set.prototype && value instanceof Set) {
    cacheable = false;
    if (Reflect.ownKeys(value).length > 0) {
      throw new TypeError("canonical sets cannot have extra properties");
    }
    const entries = [...value.values()].map((item: unknown) => encodeJson(item, ancestors));
    entries.sort(compare);
    rejectDuplicates(entries, "set members");
    text = `["set",[${entries.join(",")}]]`;
  } else {
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("canonical records must be plain objects");
    }
    const keys = Reflect.ownKeys(value) as string[];
    let sorted = true;
    for (let index = 0; index < keys.length; index += 1) {
      if (typeof keys[index] !== "string") {
        throw new TypeError("canonical records cannot have symbol keys");
      }
      if (index > 0 && keys[index - 1]! > keys[index]!) sorted = false;
    }
    // Code-unit order, which is `sort`'s own.
    if (!sorted) keys.sort();
    text = '["record",[';
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const item = dataProperty(value, key);
      text += `${index > 0 ? "," : ""}[${JSON.stringify(key)},${encodeJson(item, ancestors)}]`;
      if (cacheable && !settled(item)) cacheable = false;
    }
    text += "]]";
  }
  if (cacheable) frozenJson.set(value, text);
  ancestors.delete(value);
  return text;
}

function dataProperty(owner: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
    throw new TypeError("canonical properties must be own enumerable data properties");
  }
  return descriptor.value as unknown;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function rejectDuplicates(keys: readonly string[], kind: string): void {
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index] === keys[index - 1]) {
      throw new TypeError(`canonical ${kind} must have distinct encodings`);
    }
  }
}

function fail(message: string): never {
  throw new CanonicalNodeError(message);
}

function integerText(body: unknown, what: string): string {
  if (typeof body !== "string" || !/^-?\d+$/u.test(body)) return fail(`malformed ${what}`);
  return body;
}

function entries(body: unknown, what: string): unknown[] {
  if (!Array.isArray(body)) return fail(`malformed ${what}`);
  return body;
}

/** The value of a stored node. Records are null-prototype records, as the kernel encoder accepts. */
export function decodeCanonicalNode(node: unknown): unknown {
  if (!Array.isArray(node) || node.length < 1 || typeof node[0] !== "string") {
    return fail("malformed node");
  }
  const tag: string = node[0];
  if (tag === "null") {
    if (node.length !== 1) return fail("malformed null");
    return null;
  }
  if (node.length !== 2) return fail("malformed node");
  const body: unknown = node[1];
  switch (tag) {
    case "boolean":
      if (typeof body !== "boolean") return fail("malformed boolean");
      return body;
    case "string":
      if (typeof body !== "string") return fail("malformed string");
      return body;
    case "bigint":
      return BigInt(integerText(body, "bigint"));
    case "integer": {
      const value = Number(integerText(body, "integer"));
      if (!Number.isSafeInteger(value)) return fail("integer out of range");
      return value;
    }
    case "array":
      return entries(body, "array").map(decodeCanonicalNode);
    case "set":
      return new Set(entries(body, "set").map(decodeCanonicalNode));
    case "map": {
      const map = new Map<unknown, unknown>();
      for (const entry of entries(body, "map")) {
        if (!Array.isArray(entry) || entry.length !== 2) return fail("malformed map entry");
        map.set(decodeCanonicalNode(entry[0]), decodeCanonicalNode(entry[1]));
      }
      return map;
    }
    case "record": {
      const record: Record<string, unknown> = Object.create(null);
      for (const entry of entries(body, "record")) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
          return fail("malformed record entry");
        }
        Object.defineProperty(record, entry[0], {
          value: decodeCanonicalNode(entry[1]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return record;
    }
    default:
      return fail("unknown tag");
  }
}
