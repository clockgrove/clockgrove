// package-export: *

import {
  encodeCanonicalNode as canonicalNode,
  encodeCanonicalNodeJson,
  encodeSharedCanonicalNode,
  type SharedCanonicalNodes,
} from "@clockgrove/contracts";

export { canonicalNode };

export const CANONICAL_ENCODING_VERSION = "clockgrove-canonical-v1";

const utf8 = new TextEncoder();

/** Versioned, type-preserving JSON. Ordering is UTF-16 code-unit order, never locale order. */
export function canonicalSerialize(value: unknown): string {
  return `[${JSON.stringify(CANONICAL_ENCODING_VERSION)},${encodeCanonicalNodeJson(value)}]`;
}

/** SHA-256 consumers hash these exact UTF-8 bytes outside the pure kernel boundary. */
export function canonicalBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return utf8.encode(canonicalSerialize(value));
}

/**
 * Keep a tagged document and the exact versioned UTF-8 bytes that identify it. Documents made with one
 * `shared` share the nodes of what they have in common.
 */
export function canonicalDocument(value: unknown, shared: SharedCanonicalNodes = new WeakMap()) {
  // The tagged node already has canonical ordering and contains only JSON primitives and arrays.
  const node = encodeSharedCanonicalNode(value, shared);
  return { node, bytes: canonicalTextBytes(JSON.stringify(node)) };
}

/** `canonicalBytes` of a value whose node is already JSON text. */
export function canonicalTextBytes(text: string): Uint8Array<ArrayBuffer> {
  return utf8.encode(`[${JSON.stringify(CANONICAL_ENCODING_VERSION)},${text}]`);
}
