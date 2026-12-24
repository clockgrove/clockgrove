import { CANONICAL_ENCODING_VERSION } from "@clockgrove/kernel";

class DecodeError extends Error {}

function fail(message: string): never {
  throw new DecodeError(message);
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** The decimal text `canonicalBytes` writes: no leading zero, no "-0". */
function canonicalDecimal(body: unknown): body is string {
  return typeof body === "string" && /^(?:0|-?[1-9]\d*)$/u.test(body);
}

/** Each text must sort strictly after the one before it, as the encoder orders and dedupes them. */
function ascending(texts: readonly string[], what: string): void {
  for (let index = 1; index < texts.length; index += 1)
    if (!(texts[index - 1]! < texts[index]!)) fail(`unordered ${what}`);
}

/**
 * The value of a node the encoder could have written: integers and bigints in canonical decimal,
 * record keys and the encodings of set members and map keys strictly ascending. With the node's
 * JSON text equal to `JSON.stringify` of it, re-encoding the value gives the same text.
 */
function decodeNode(node: unknown): unknown {
  if (!isArray(node) || node.length < 1 || typeof node[0] !== "string") fail("malformed node");
  const tag = node[0];
  if (tag === "null") {
    if (node.length !== 1) fail("malformed null");
    return null;
  }
  if (node.length !== 2) fail("malformed node");
  const body = node[1];
  switch (tag) {
    case "boolean":
      if (typeof body !== "boolean") fail("malformed boolean");
      return body;
    case "string":
      if (typeof body !== "string") fail("malformed string");
      return body;
    case "bigint":
      if (!canonicalDecimal(body)) fail("malformed bigint");
      return BigInt(body);
    case "integer": {
      if (!canonicalDecimal(body)) fail("malformed integer");
      const value = Number(body);
      if (!Number.isSafeInteger(value)) fail("integer out of range");
      return value;
    }
    case "array":
      if (!isArray(body)) fail("malformed array");
      return body.map(decodeNode);
    case "set":
      if (!isArray(body)) fail("malformed set");
      ascending(
        body.map((member) => JSON.stringify(member)),
        "set",
      );
      return new Set(body.map(decodeNode));
    case "map": {
      if (!isArray(body)) fail("malformed map");
      const map = new Map<unknown, unknown>();
      const keys: string[] = [];
      for (const entry of body) {
        if (!isArray(entry) || entry.length !== 2) fail("malformed map entry");
        keys.push(JSON.stringify(entry[0]));
        map.set(decodeNode(entry[0]), decodeNode(entry[1]));
      }
      ascending(keys, "map");
      return map;
    }
    case "record": {
      if (!isArray(body)) fail("malformed record");
      const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      let previous: string | undefined;
      for (const entry of body) {
        if (!isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string")
          fail("malformed record entry");
        if (previous !== undefined && !(previous < entry[0])) fail("unordered record");
        previous = entry[0];
        Object.defineProperty(record, entry[0], {
          value: decodeNode(entry[1]),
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

/** Whether two byte strings hold exactly the same bytes. */
export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false;
  return true;
}

/**
 * Strict decoder of kernel `canonicalBytes`. Returns `{ ok: false }` unless the bytes are valid UTF-8
 * and re-encoding the decoded value reproduces them exactly. That holds when every node is one the
 * encoder writes (see `decodeNode`) and the text is `JSON.stringify` of what it parses to, which is
 * checked instead of encoding the value again.
 */
export function decodeCanonicalBytes(
  bytes: Uint8Array,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (!isArray(parsed) || parsed.length !== 2 || parsed[0] !== CANONICAL_ENCODING_VERSION)
      return { ok: false };
    const value = decodeNode(parsed[1]);
    if (JSON.stringify(parsed) !== text) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}
