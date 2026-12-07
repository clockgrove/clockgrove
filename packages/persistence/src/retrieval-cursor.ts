import type { MemoryCandidate } from "@clockgrove/application";
import { INGESTION_INDEX_VERSION } from "@clockgrove/contracts";
import { EncryptJWT, jwtDecrypt, jwtVerify, SignJWT } from "jose";

/** Index-format version, independent of unrelated canonical writes. */
export const RETRIEVAL_INDEX_VERSION = INGESTION_INDEX_VERSION;
// Sixty 1,024-byte IDs can each expand sixfold in JSON and twice through base64url.
const MAX_CURSOR_LENGTH = 1024 * 1024;
const TYPE = "clockgrove-retrieval+jwt";

export interface RetrievalCursorSnapshot {
  readonly binding: string;
  readonly candidates: readonly MemoryCandidate[];
  readonly offset: number;
}

export async function encodeRetrievalCursor(
  snapshot: RetrievalCursorSnapshot,
  key: Uint8Array,
): Promise<string> {
  // Three scopes each contribute at most twenty candidates; cursors retain no server-side rows.
  const signed = await new SignJWT({ ...snapshot, indexVersion: RETRIEVAL_INDEX_VERSION })
    .setProtectedHeader({ alg: "HS256", typ: TYPE })
    .setIssuedAt()
    .sign(key);
  const cursor = await new EncryptJWT({ signed })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: TYPE })
    .setIssuedAt()
    .encrypt(key);
  if (cursor.length > MAX_CURSOR_LENGTH) throw new Error("invalid retrieval cursor");
  return cursor;
}

export async function decodeRetrievalCursor(
  cursor: string,
  key: Uint8Array,
  binding: string,
): Promise<RetrievalCursorSnapshot> {
  if (cursor.length > MAX_CURSOR_LENGTH) throw new Error("invalid retrieval cursor");
  const decrypted = await jwtDecrypt(cursor, key, {
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
    typ: TYPE,
  });
  if (typeof decrypted.payload.signed !== "string") throw new Error("invalid retrieval cursor");
  const { payload } = await jwtVerify(decrypted.payload.signed, key, {
    algorithms: ["HS256"],
    typ: TYPE,
  });
  if (
    payload.indexVersion !== RETRIEVAL_INDEX_VERSION ||
    payload.binding !== binding ||
    !Array.isArray(payload.candidates) ||
    payload.candidates.length > 60 ||
    !Number.isSafeInteger(payload.offset) ||
    Number(payload.offset) < 0 ||
    Number(payload.offset) > payload.candidates.length
  )
    throw new Error("invalid retrieval cursor");
  return {
    binding,
    candidates: payload.candidates as MemoryCandidate[],
    offset: Number(payload.offset),
  };
}
