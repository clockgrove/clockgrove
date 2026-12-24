import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  decodeBrowserScope,
  decodeOpaqueId,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { runTextClient } from "../../../packages/client/text/text-client.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { literal } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { FIXTURE_PACK } from "../local/world-pack.js";

it("reads public Ecology against dev:world and refuses foreign scopes without ending text input", async () => {
  let fixture: { tools: { psql: string }; environment: Record<string, string> } | undefined;
  // Capture the real database for the same sibling-state setup as the away-summary journey.
  const original = database.withDisposableDatabase;
  const capture = vi
    .spyOn(database, "withDisposableDatabase")
    .mockImplementation((operation: (value: unknown) => Promise<unknown>, options: unknown) =>
      original(async (value: typeof fixture) => {
        fixture = value;
        return operation(value);
      }, options),
    );
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let ready!: (value: LocalWorldReady) => void;
  const readiness = new Promise<LocalWorldReady>((resolve) => {
    ready = resolve;
  });
  const running = runLocalWorld({ pack: FIXTURE_PACK, port: 0, sessionMs: 60_000 }, ready, stopped);
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      stop();
      try {
        await running;
      } finally {
        capture.mockRestore();
      }
    })());
  onTestFinished(cleanup);
  try {
    const {
      origin,
      scope: rawScope,
      player,
    } = await Promise.race([
      readiness,
      running.then(() => {
        throw new Error("dev:world exited before ready");
      }),
    ]);
    const scope = decodeBrowserScope(rawScope);
    const printed: string[] = [];
    let credential = player.credential;
    const input = async function* () {
      yield "ecology";
      credential = "invalid-credential";
      yield "ecology";
      credential = player.credential;
      yield "ecology extra";
      yield "ecology";
      yield "help";
      yield "quit";
    };
    const client = await runTextClient({
      origin,
      scope,
      credential: async () => credential,
      input: input(),
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const ecology = printed.filter((text) => text.startsWith("Ecology: "));
    expect(ecology).toHaveLength(2);
    expect(ecology[1]).toBe(ecology[0]);
    expect(JSON.parse(ecology[0]!.slice("Ecology: ".length))).toEqual({
      version: 1,
      ...scope,
      privacyClass: "public_scene",
      revision: "0",
      simulationTime: "8640000000",
      weather: { rainIntensity: 0 },
      resources: [
        "fixture.den-stash",
        "fixture.pantry-bin",
        "fixture.snack-dish",
        "fixture.trash-can",
      ]
        .map((objectId) => ({ objectId, kind: "food", quantity: 0 }))
        .concat([{ objectId: "fixture.water-bowl", kind: "water", quantity: 0 }]),
      vegetation: ["fixture.cedar", "fixture.herb"].map((objectId) => ({
        objectId,
        stage: 0,
        growingMs: "0",
        wetness: 0,
        wetnessRemainder: "0",
        integratedAt: "8640000000",
      })),
      envelope: { status: "not_configured" },
    });
    expect(printed).toContain("ecology refused: malformed-token\n");
    expect(printed).toContain("usage: ecology\n");
    expect(printed.at(-1)).toContain("ecology");
    expect(printed.join("")).not.toContain(player.credential);
    const world = new WorldClient(origin);
    for (const foreign of [
      { tenantId: decodeOpaqueId("other-tenant", "TenantId") },
      { worldId: decodeOpaqueId("other-world", "WorldId") },
      { timelineId: decodeOpaqueId("other-timeline", "TimelineId") },
      { spaceId: decodeOpaqueId("other-space", "SpaceId") },
    ])
      await expect(
        world.readEcology(
          async () => player.credential,
          { ...scope, ...foreign },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ status: 403 });
    // The local harness initializes only the first partition; both spaces share this genesis state.
    await database.psqlQuery(
      fixture!.tools,
      fixture!.environment,
      `
      INSERT INTO clockgrove.partition_states
        (tenant_id, world_id, timeline_id, partition_id, space_id, revision, covered_head_sequence,
         simulation_time, document_version, document, document_hash, state_hash, clock_policy)
      SELECT sibling.tenant_id, sibling.world_id, sibling.timeline_id, sibling.partition_id,
             sibling.space_id, state.revision, state.covered_head_sequence, state.simulation_time,
             state.document_version, state.document, state.document_hash, state.state_hash, state.clock_policy
        FROM clockgrove.partition_states state
        JOIN clockgrove.timeline_partitions sibling USING (tenant_id, world_id, timeline_id)
       WHERE state.space_id=${literal(scope.spaceId)}
         AND sibling.space_id='fixture.zz-household-store';
      INSERT INTO clockgrove.partition_state_rows
      SELECT held.tenant_id, held.timeline_id, sibling.partition_id, held.collection, held.row_key, held.value
        FROM clockgrove.partition_state_rows held
        JOIN clockgrove.timeline_partitions source USING (tenant_id, timeline_id, partition_id)
        JOIN clockgrove.timeline_partitions sibling USING (tenant_id, world_id, timeline_id)
       WHERE source.space_id=${literal(scope.spaceId)}
         AND sibling.space_id='fixture.zz-household-store';
      INSERT INTO clockgrove.partition_schedules
        (tenant_id, world_id, timeline_id, partition_id, space_id, schedule_id, idempotency_key,
         owner_partition_id, due_at, priority, tie_break_key, kind, payload_version, catch_up_class,
         supersedes, item, item_hash, status, scheduled_by_command_id)
      SELECT sibling.tenant_id, sibling.world_id, sibling.timeline_id, sibling.partition_id,
             sibling.space_id, schedule.schedule_id, schedule.idempotency_key,
             schedule.owner_partition_id, schedule.due_at, schedule.priority, schedule.tie_break_key,
             schedule.kind, schedule.payload_version, schedule.catch_up_class, schedule.supersedes,
             schedule.item, schedule.item_hash, schedule.status, schedule.scheduled_by_command_id
        FROM clockgrove.partition_schedules schedule
        JOIN clockgrove.timeline_partitions sibling USING (tenant_id, world_id, timeline_id)
       WHERE schedule.space_id=${literal(scope.spaceId)} AND schedule.status='pending'
         AND sibling.space_id='fixture.zz-household-store';`,
    );
    const household = await world.readEcology(
      async () => player.credential,
      { ...scope, spaceId: decodeOpaqueId("fixture.zz-household-store", "SpaceId") },
      new AbortController().signal,
    );
    expect(household.resources).toEqual([
      { objectId: "fixture.household-food", kind: "food", quantity: 4096 },
      { objectId: "fixture.household-water", kind: "water", quantity: 4096 },
      { objectId: "fixture.rule-tally", kind: "water", quantity: 0 },
    ]);
    expect(household.vegetation).toEqual([]);
  } finally {
    await cleanup();
  }
});

it("reports an installed ecology envelope as unavailable without inventing healthy status or measurements", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "text-ecology-envelope-"));
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let running: Promise<void> | undefined;
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      stop();
      try {
        await running;
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    })());
  onTestFinished(cleanup);
  try {
    const pack = path.join(temporary, "pack");
    await cp(FIXTURE_PACK, pack, { recursive: true });
    const policy = JSON.stringify({
      type: "clockgrove.ecology-envelope-policy",
      schemaVersion: 1,
      windowMs: 86400000,
      measures: Object.fromEntries(
        [
          "population",
          "foodAvailability",
          "averageUnmetNeeds",
          "shelterUse",
          "eventVolume",
          "modelCalls",
          "dormantActivations",
          "storageGrowth",
        ].map((name) => [name, { min: 0, max: 10000 }]),
      ),
    });
    await writeFile(path.join(pack, "resources/policies/envelope.json"), policy);
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.policies.push({
      id: "fixture.envelope",
      version: 1,
      path: "policies/envelope.json",
      sha256: createHash("sha256").update(policy).digest("hex"),
    });
    await writeFile(manifestPath, JSON.stringify(manifest));
    let ready!: (value: LocalWorldReady) => void;
    const readiness = new Promise<LocalWorldReady>((resolve) => {
      ready = resolve;
    });
    running = runLocalWorld({ pack, port: 0, sessionMs: 60_000 }, ready, stopped);
    const {
      origin,
      scope: rawScope,
      player,
    } = await Promise.race([
      readiness,
      running.then(() => {
        throw new Error("dev:world exited before ready");
      }),
    ]);
    const printed: string[] = [];
    const client = await runTextClient({
      origin,
      scope: decodeBrowserScope(rawScope),
      credential: async () => player.credential,
      input: (async function* () {
        yield "ecology";
        yield "quit";
      })(),
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const ecology = printed.filter((text) => text.startsWith("Ecology: "));
    expect(ecology).toHaveLength(1);
    expect(JSON.parse(ecology[0]!.slice("Ecology: ".length)).envelope).toEqual({
      status: "unavailable",
      reason: "complete_window_measurements_unavailable",
    });
    expect(ecology[0]).not.toContain("modelCalls");
  } finally {
    await cleanup();
  }
});
