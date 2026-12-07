import type { MemoryCandidate } from "@clockgrove/application";
import { expect, it } from "vitest";
import { decodeRetrievalCursor, encodeRetrievalCursor } from "../src/retrieval-cursor.js";

it("resumes a full page snapshot with long actor IDs and ordinary source IDs", async () => {
  const key = new Uint8Array(32).fill(7);
  const binding = "a".repeat(64);
  const candidates: MemoryCandidate[] = Array.from({ length: 60 }, (_, i) => {
    const actor = i < 20;
    return {
      kind: actor ? "episode" : "source",
      scope: actor ? "actor" : i < 40 ? "space" : "world",
      sourceId: actor
        ? (`episode:${i}/` + '"shelf"/'.repeat(150)).slice(0, 1024)
        : `ingestion:${i.toString(16).padStart(64, "0")}`,
      ...(actor ? {} : { chunkOrdinal: 0 }),
      revision: 1,
      indexVersion: 1,
      sourceHash: "f".repeat(64),
      tokens: 24,
      score: 1000 - i,
      relationship: 0,
    };
  });
  const snapshot = { binding, candidates, offset: 10 };
  const cursor = await encodeRetrievalCursor(snapshot, key);
  expect(await decodeRetrievalCursor(cursor, key, binding)).toEqual(snapshot);
  await expect(
    encodeRetrievalCursor({ ...snapshot, candidates: [...candidates, candidates[0]!] }, key),
  ).rejects.toThrow("invalid retrieval cursor");
  await expect(
    encodeRetrievalCursor({ ...snapshot, offset: candidates.length + 1 }, key),
  ).rejects.toThrow("invalid retrieval cursor");
});

it("bounds received cursor lengths before opening their JOSE envelopes", async () => {
  await expect(
    decodeRetrievalCursor("a".repeat(320 * 1024 + 1), new Uint8Array(32), "binding"),
  ).rejects.toThrow("invalid retrieval cursor");
});
