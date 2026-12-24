import {
  encodeCanonicalNode as canonicalNode,
  encodeCanonicalNodeJson,
} from "@clockgrove/contracts";

export { canonicalNode };

export const CANONICAL_ENCODING_VERSION = "clockgrove-canonical-v1";

/** Versioned, type-preserving JSON. Ordering is UTF-16 code-unit order, never locale order. */
export function canonicalSerialize(value: unknown): string {
  return `[${JSON.stringify(CANONICAL_ENCODING_VERSION)},${encodeCanonicalNodeJson(value)}]`;
}

/** SHA-256 consumers hash these exact UTF-8 bytes outside the pure kernel boundary. */
export function canonicalBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(canonicalSerialize(value));
}

/** Keep a tagged document and the exact versioned UTF-8 bytes that identify it. */
export function canonicalDocument(value: unknown) {
  const node = canonicalNode(value);
  return { node, bytes: new TextEncoder().encode(serializeNode(node)) };
}

function serializeNode(node: readonly unknown[]): string {
  return JSON.stringify([CANONICAL_ENCODING_VERSION, node]);
}
