import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlAuthoringWorkflowStore } from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import { authorization, type JournalDatabase, openJournalDatabase } from "./journal-request.js";

let db: JournalDatabase;
beforeAll(async () => {
  db = await openJournalDatabase(2);
}, 60_000);
afterAll(() => db?.close());

it("persists exact workflow steps across store reconstruction and fences concurrent revisions", async () => {
  const auth = {
    ...authorization("a", ["public_scene"]),
    principalId: "system:world:world-j-a",
  } as never;
  const human = authorization("a", ["public_scene"]) as never;
  const key = {
    tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
    applicationRunId: decodeOpaqueId("authoring-one", "RunId"),
  };
  const input = {
    ...key,
    worldId: decodeOpaqueId("world-j-a", "WorldId"),
    timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
    request: { source: "hand-authored", hash: "pond" },
  };
  const store = new PostgreSqlAuthoringWorkflowStore(db.clients[0]!);
  expect((await store.register(auth, input, 10n)).state).toBe("requested");
  expect(await store.register(auth, input, 99n)).toEqual(await store.register(auth, input, 10n));
  await expect(
    store.register(auth, { ...input, request: { hash: "changed" } }, 10n),
  ).rejects.toThrow("identity conflict");
  await expect(
    store.transition(human, key, "forbidden", 0n, { type: "start", source: "hand-authored" }, 11n),
  ).rejects.toThrow();
  const compiling = await store.transition(
    auth,
    key,
    "start",
    0n,
    { type: "start", source: "hand-authored" },
    11n,
  );
  expect(compiling).toMatchObject({ state: "compiling", revision: 1n, enteredAt: 11n });
  const recovered = new PostgreSqlAuthoringWorkflowStore(db.clients[1]!);
  expect((await recovered.read(auth, key)).snapshot).toEqual(compiling);
  expect(
    await recovered.transition(
      auth,
      key,
      "start",
      0n,
      { type: "start", source: "hand-authored" },
      999n,
    ),
  ).toEqual(compiling);
  await expect(
    recovered.transition(auth, key, "start", 0n, { type: "start", source: "compiler" }, 11n),
  ).rejects.toThrow("identity conflict");
  await expect(
    store.transition(
      auth,
      key,
      "stale",
      0n,
      { type: "compiled", changesetHash: "pond", needsAnswers: true },
      12n,
    ),
  ).rejects.toThrow("revision conflict");
  await expect(
    store.transition(auth, key, "illegal", 1n, { type: "validated" }, 12n),
  ).rejects.toThrow("illegal_transition");
  const wait = await store.transition(
    auth,
    key,
    "compile",
    1n,
    { type: "compiled", changesetHash: "pond", needsAnswers: true },
    12n,
  );
  expect(wait.waitExpiresAt).toBe(604800012n);
  const ended = await recovered.transition(auth, key, "expiry", 2n, { type: "expire" }, 604800012n);
  expect(ended).toMatchObject({
    state: "expired",
    revision: 3n,
    evidence: { changesetHash: "pond" },
  });
  expect(await db.truth("SELECT count(*) FROM clockgrove.authoring_workflow_transitions")).toBe(
    "3",
  );
  expect(await db.truth("SELECT terminal::text FROM clockgrove.authoring_workflows")).toBe("true");
}, 30_000);
