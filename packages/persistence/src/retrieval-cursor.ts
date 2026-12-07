import type { MemoryCandidate } from "@clockgrove/application";
import { ACTOR_MEMORY_CANDIDATE_LIMIT, INGESTION_INDEX_VERSION } from "@clockgrove/contracts";
import { EncryptJWT, jwtDecrypt, jwtVerify, SignJWT } from "jose";

/** Index-format version, independent of unrelated canonical writes. */
export const RETRIEVAL_INDEX_VERSION = INGESTION_INDEX_VERSION;
const TYPE = "clockgrove-retrieval+jwt";
const MAX_CANDIDATES = 3 * ACTOR_MEMORY_CANDIDATE_LIMIT;
// The actor scope holds 20 IDs of up to 1,024 UTF-8 bytes, each JSON byte escaping to at
// most six. The other 40 IDs are 74-byte ingestion digests. Allow 512 bytes per candidate
// for fixed metadata, then two base64url encodings (16/9 expansion) and the JOSE envelopes.
const MAX_CURSOR_LENGTH = 320 * 1024;

function boundedCursor(cursor: string): string {
  if (cursor.length > MAX_CURSOR_LENGTH) throw new Error("invalid retrieval cursor");
  return cursor;
}

function checkSnapshotBounds(candidates: unknown, offset: unknown): void {
  if (
    !Array.isArray(candidates) ||
    candidates.length > MAX_CANDIDATES ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > candidates.length
  )
    throw new Error("invalid retrieval cursor");
}

export interface RetrievalCursorSnapshot {
  readonly binding: string;
  readonly candidates: readonly MemoryCandidate[];
  readonly offset: number;
}

export async function encodeRetrievalCursor(
  snapshot: RetrievalCursorSnapshot,
  key: Uint8Array,
): Promise<string> {
  checkSnapshotBounds(snapshot.candidates, snapshot.offset);
  const signed = await new SignJWT({ ...snapshot, indexVersion: RETRIEVAL_INDEX_VERSION })
    .setProtectedHeader({ alg: "HS256", typ: TYPE })
    .setIssuedAt()
    .sign(key);
  const cursor = await new EncryptJWT({ signed })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: TYPE })
    .setIssuedAt()
    .encrypt(key);
  return boundedCursor(cursor);
}

export async function decodeRetrievalCursor(
  cursor: string,
  key: Uint8Array,
  binding: string,
): Promise<RetrievalCursorSnapshot> {
  const decrypted = await jwtDecrypt(boundedCursor(cursor), key, {
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
    typ: TYPE,
  });
  if (typeof decrypted.payload.signed !== "string") throw new Error("invalid retrieval cursor");
  const { payload } = await jwtVerify(decrypted.payload.signed, key, {
    algorithms: ["HS256"],
    typ: TYPE,
  });
  if (payload.indexVersion !== RETRIEVAL_INDEX_VERSION || payload.binding !== binding)
    throw new Error("invalid retrieval cursor");
  checkSnapshotBounds(payload.candidates, payload.offset);
  return {
    binding,
    candidates: payload.candidates as MemoryCandidate[],
    offset: Number(payload.offset),
  };
}
