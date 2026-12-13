import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  decodeBrowserScope,
  decodeOpaqueId,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { parseCommand, runTextClient } from "../../../packages/client/text/text-client.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { FIXTURE_PACK } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

it("reads resident life history, own archives and recorded death through dev:world at the viewer ceiling", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "text-residents-"));
  let fixture: { tools: { psql: string }; environment: Record<string, string> } | undefined;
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
  let running: Promise<void> | undefined;
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      stop();
      try {
        await running;
      } finally {
        capture.mockRestore();
        await rm(temporary, { recursive: true, force: true });
      }
    })());
  onTestFinished(cleanup);
  try {
    const pack = path.join(temporary, "pack");
    await cp(FIXTURE_PACK, pack, { recursive: true });
    const policyPath = path.join(pack, "resources/policies/behavior.json");
    const policy = JSON.parse(await readFile(policyPath, "utf8"));
    // Start one simulated millisecond before death, rather than advancing through 25 days.
    policy.policy.lifecycle.kinds[0].stages[3].startsAtAgeMs = { $bigint: "8000000000" };
    policy.policy.lifecycle.kinds[0].lifespanMs = { $bigint: "8640000001" };
    const bytes = JSON.stringify(policy);
    await writeFile(policyPath, bytes);
    const manifestPath = path.join(pack, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.policies.find(
      (entry: { path: string }) => entry.path === "policies/behavior.json",
    ).sha256 = createHash("sha256").update(bytes).digest("hex");
    await writeFile(manifestPath, JSON.stringify(manifest));
    let ready!: (value: LocalWorldReady) => void;
    const readiness = new Promise<LocalWorldReady>((resolve) => {
      ready = resolve;
    });
    running = runLocalWorld(
      { pack, port: 0, sessionMs: 60_000, seed: "residents-history" },
      ready,
      stopped,
    );
    const {
      origin,
      scope: rawScope,
      owner,
      player,
    } = await Promise.race([
      readiness,
      running.then(() => {
        throw new Error("dev:world exited before ready");
      }),
    ]);
    const scope = decodeBrowserScope(rawScope);
    const world = new WorldClient(origin);
    const signal = new AbortController().signal;
    const request = {
      version: 1 as const,
      ...scope,
      actorId: decodeOpaqueId("fixture.keeper", "ObjectId"),
    };
    const post = async (route: string, credential: string, fields: object) => {
      const response = await fetch(new URL(`/v1/runtime/${route}`, origin), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...scope, ...fields }),
      });
      return { status: response.status, body: await response.json() };
    };
    const opened = await post("conversations/create", player.credential, {
      actorId: request.actorId,
      channel: "fake",
      title: "My keeper archive",
    });
    expect(opened.status).toBe(200);
    const sessionId = opened.body.sessionId;
    expect(
      (await post("conversations/archive", player.credential, { sessionId, archived: true }))
        .status,
    ).toBe(200);
    const foreign = await post("conversations/create", owner.credential, {
      actorId: request.actorId,
      channel: "fake",
      title: "Another principal archive",
    });
    expect(foreign.status).toBe(200);
    expect(
      (
        await post("conversations/archive", owner.credential, {
          sessionId: foreign.body.sessionId,
          archived: true,
        })
      ).status,
    ).toBe(200);
    const publicHistory = await world.readResidentHistory(
      async () => player.credential,
      request,
      signal,
    );
    expect(publicHistory).toMatchObject({
      actorId: "fixture.keeper",
      status: "alive",
      lifecycle: "withheld",
      parentIds: [],
      household: {
        householdId: "fixture.household",
        memberIds: ["fixture.companion", "fixture.dependent", "fixture.keeper"],
      },
      events: [],
      beforeSequence: null,
    });
    expect(publicHistory.archives).toEqual([
      {
        sessionId,
        title: "My keeper archive",
        state: "archived",
        createdAt: opened.body.createdAt,
        updatedAt: expect.any(String),
      },
    ]);
    const inspected = await world.readResidentHistory(
      async () => owner.credential,
      request,
      signal,
    );
    expect(inspected.lifecycle).toEqual({
      stage: "elder",
      stageIndex: 3,
      bornAt: "0",
      generation: 0,
    });
    expect(inspected.archives).toEqual([
      {
        sessionId: foreign.body.sessionId,
        title: "Another principal archive",
        state: "archived",
        createdAt: foreign.body.createdAt,
        updatedAt: expect.any(String),
      },
    ]);
    const child = await world.readResidentHistory(
      async () => player.credential,
      { ...request, actorId: decodeOpaqueId("fixture.dependent", "ObjectId") },
      signal,
    );
    expect(child.parentIds).toEqual(["fixture.companion", "fixture.keeper"]);
    const command = {
      schemaVersion: 1,
      ...scope,
      routingEpoch: "1",
      authorityEpoch: "1",
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId: "residents-death",
        type: "world.advance",
        target: {
          version: 1,
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          kind: "world",
          id: scope.worldId,
        },
        expected: {},
        issuedAt: "2026-12-01T00:00:00.000Z",
        context: { version: 1, correlationId: "residents-death", requestId: "residents-death" },
        attribution: { effectiveActorId: "text-reader", causalRootActionId: "residents-death" },
        payload: { schemaVersion: 1, targetTime: 8640000001n, maxInputs: 64, maxEvents: 256 },
      }),
    };
    const committed = await post("commands", player.credential, command);
    expect(committed.status).toBe(200);
    expect(decodeCanonicalNode(committed.body)).toMatchObject({ outcome: "committed" });
    const dead = await world.readResidentHistory(async () => player.credential, request, signal);
    expect(dead.status).toBe("dead");
    expect(dead.lifecycle).toBe("withheld");
    expect(dead.parentIds).toEqual([]);
    expect(dead.events).toContainEqual({
      eventId: expect.any(String),
      commandId: "residents-death",
      type: "lifecycle.died",
      simulationTime: "8640000001",
      reason: "Reached the end of its lifespan.",
    });
    expect(JSON.stringify(dead)).not.toMatch(/stageIndex|stageName|health|dueAt|bornAt|generation/);
    expect(dead.archives).toEqual(publicHistory.archives);
    const historyBefore = await world.readResidentHistory(
      async () => player.credential,
      { ...request, beforeSequence: "1" },
      signal,
    );
    expect(historyBefore.events).toEqual([]);
    expect(historyBefore.beforeSequence).toBeNull();
    for (const [key, value] of [
      ["tenantId", "foreign-tenant"],
      ["worldId", "foreign-world"],
      ["timelineId", "foreign-timeline"],
      ["spaceId", "foreign-space"],
    ]) {
      expect(
        (await post("residents/history", player.credential, { ...request, [key!]: value })).status,
      ).toBe(403);
    }
    expect(
      (
        await post("residents/history", player.credential, {
          ...request,
          actorId: "unknown-resident",
        })
      ).status,
    ).toBe(404);
    const opaque = 'actor pond "quoted"\\branch';
    expect(parseCommand(`residents ${JSON.stringify(opaque)} 1`)).toEqual({
      kind: "residents",
      actorId: opaque,
      beforeSequence: "1",
    });
    const printed: string[] = [];
    let credential = "invalid";
    const input = async function* () {
      yield "residents fixture.keeper";
      credential = player.credential;
      yield "residents fixture.keeper";
      yield 'residents "unterminated';
      yield "help";
      yield "quit";
    };
    const text = await runTextClient({
      origin,
      scope,
      credential: async () => credential,
      input: input(),
      output: { write: (line) => printed.push(line) },
    });
    try {
      await text.done;
    } finally {
      await text.stop();
    }
    expect(printed.some((line) => line.startsWith("residents refused:"))).toBe(true);
    expect(
      JSON.parse(
        printed.find((line) => line.startsWith("Residents: "))!.slice("Residents: ".length),
      ),
    ).toEqual(dead);
    expect(printed.some((line) => line.includes("Commands:"))).toBe(true);
    await database.psqlQuery(
      fixture!.tools,
      fixture!.environment,
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-player'`,
    );
    expect(
      (await world.readResidentHistory(async () => player.credential, request, signal)).archives,
    ).toBe("withheld");
  } finally {
    await cleanup();
  }
});
