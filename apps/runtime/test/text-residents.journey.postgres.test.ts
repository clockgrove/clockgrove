import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  encodePartitionState,
} from "@clockgrove/application";
import type { SimTimeMs } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { LIFECYCLE_MAX_LINEAGE, moveDeadToLineage } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  PostgreSqlDispatchStore,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  decodeResidentHistory,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { parseCommand, runTextClient } from "../../../packages/client/text/text-client.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { FIXTURE_PACK } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { catchUpDeath } from "../src/perceptions.js";
import { decodeWorldCommandInput, PostgreSqlCommandOwner } from "../src/world-commands.js";
import { trustedTestContext } from "./trusted-context.js";
import { withClient } from "./world-fixture.js";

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
        body: JSON.stringify(route === "commands" ? fields : { version: 1, ...scope, ...fields }),
      });
      return { status: response.status, body: await response.json() };
    };
    const opened = await post("conversations/create", player.credential, {
      actorId: request.actorId,
      channel: "fake",
      title: "My keeper archive",
    });
    expect(opened.status).toBe(200);
    const ownSession = decodeConversationSession(opened.body);
    const sessionId = ownSession.sessionId;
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
    const foreignSession = decodeConversationSession(foreign.body);
    expect(
      (
        await post("conversations/archive", owner.credential, {
          sessionId: foreignSession.sessionId,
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
        createdAt: ownSession.createdAt,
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
        sessionId: foreignSession.sessionId,
        title: "Another principal archive",
        state: "archived",
        createdAt: foreignSession.createdAt,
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
    // The pack's rules fire on the advance's routine selections, and their post-commit pass commits
    // after the advance returns. Disabling them keeps the partition still while its revision is read.
    const rulesOff = await post("commands", owner.credential, {
      ...command,
      command: encodeCanonicalNode({
        ...(decodeCanonicalNode(command.command) as object),
        commandId: "residents-rules-off",
        type: "DisableRule",
        context: {
          version: 1,
          correlationId: "residents-rules-off",
          requestId: "residents-rules-off",
        },
        attribution: { effectiveActorId: "text-reader", causalRootActionId: "residents-rules-off" },
        payload: { schemaVersion: 1 },
      }),
    });
    expect(rulesOff.status, JSON.stringify(rulesOff.body)).toBe(200);
    expect(decodeCanonicalNode(rulesOff.body)).toMatchObject({ outcome: "committed" });
    const committed = await post("commands", owner.credential, command);
    expect(committed.status).toBe(200);
    expect(decodeCanonicalNode(committed.body)).toMatchObject({ outcome: "committed" });
    const sql = (text: string) => database.psqlQuery(fixture!.tools, fixture!.environment, text);
    const envelope = JSON.parse(
      await sql(`SELECT jsonb_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,
      'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,
      'correlationId',e.correlation_id,'payload',d.payload) FROM clockgrove.event_dispatches d
      JOIN clockgrove.events e ON e.tenant_id=d.tenant_id AND e.event_id=d.event_id
      WHERE d.dispatch_id='residents-death:dispatch:world-reactions'`),
    );
    await withClient(fixture!.environment, (client) =>
      new PostgreSqlDispatchStore(client).consumeWorldReaction(
        envelope,
        catchUpDeath(client, new PostgreSqlArtifactStore(client)),
      ),
    );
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
    expect(dead.archives).toEqual([
      {
        sessionId,
        title: "My keeper archive",
        state: "locked",
        createdAt: ownSession.createdAt,
        updatedAt: expect.any(String),
      },
    ]);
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
    ).toBe(409);
    const opaque = 'actor pond "quoted"\\branch';
    expect(parseCommand(`residents ${JSON.stringify(opaque)} 1`)).toEqual({
      kind: "residents",
      actorId: opaque,
      beforeSequence: "1",
    });
    const printed: string[] = [];
    let credential = player.credential;
    let textRevision: string | undefined;
    const input = async function* () {
      credential = "invalid";
      yield "residents fixture.keeper";
      credential = player.credential;
      // The partition's current revision, read independently of the command that reports it.
      textRevision = (
        await sql(`SELECT revision::text FROM clockgrove.partition_states
          WHERE tenant_id='${scope.tenantId}' AND world_id='${scope.worldId}'
            AND timeline_id='${scope.timelineId}' AND space_id='${scope.spaceId}'`)
      ).trim();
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
    ).toEqual({ ...dead, revision: textRevision });
    // Nothing committed since the death was read: the world was still while the command was served.
    expect(textRevision).toBe(dead.revision);
    expect(printed.some((line) => line.includes("Commands:"))).toBe(true);
    const historyHead = (
      await sql(`SELECT covered_head_sequence::text FROM clockgrove.partition_states
        WHERE tenant_id='${scope.tenantId}' AND world_id='${scope.worldId}'
          AND timeline_id='${scope.timelineId}' AND space_id='${scope.spaceId}'`)
    ).trim();
    // Pagination needs canonical journal positions, not 100 extra HTTP/Hyperdrive round trips.
    await withClient(fixture!.environment, async (client) => {
      const commandOwner = new PostgreSqlCommandOwner(client);
      const membership = JSON.parse(
        await sql(`SELECT jsonb_build_object('membershipId',membership_id,'personaId',persona_id)
          FROM clockgrove.world_memberships
          WHERE tenant_id='${scope.tenantId}' AND world_id='${scope.worldId}'
            AND timeline_id='${scope.timelineId}' AND space_id='${scope.spaceId}'
            AND principal_id='${owner.principalId}'`),
      );
      const context = constructTrustedExecutionContext({
        ...trustedTestContext(),
        ...scope,
        principalId: owner.principalId,
        worldMembershipId: decodeOpaqueId(membership.membershipId, "WorldMembershipId"),
        personaId: decodeOpaqueId(membership.personaId, "WorldPersonaId"),
        grants: ["runtime:world-command"],
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      });
      for (let index = 0; index < 100; index++) {
        const weather = {
          ...command,
          command: encodeCanonicalNode({
            schemaVersion: 1,
            commandId: `resident-page-${index}`,
            type: "world.weather.set",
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
            context: {
              version: 1,
              correlationId: "resident-pages",
              requestId: `resident-page-${index}`,
            },
            attribution: {
              effectiveActorId: "text-reader",
              causalRootActionId: `resident-page-${index}`,
            },
            payload: { schemaVersion: 2, rainIntensity: index % 2 === 0 ? 1000 : 0 },
          }),
        };
        const receipt = await commandOwner.submit(decodeWorldCommandInput(weather), context);
        expect(receipt, JSON.stringify(encodeCanonicalNode(receipt))).toMatchObject({
          outcome: "committed",
        });
      }
    });
    const latest = await world.readResidentHistory(async () => player.credential, request, signal);
    expect(latest.events).toEqual([]);
    expect(latest.beforeSequence).toBe((BigInt(historyHead) + 1n).toString());
    const earlier = await world.readResidentHistory(
      async () => player.credential,
      { ...request, beforeSequence: latest.beforeSequence! },
      signal,
    );
    expect(earlier.events).toEqual(dead.events);
    expect(earlier.beforeSequence).toBeNull();
    // Model canonical birth compaction, keeping the committed death and its causal journal intact.
    const stored = await withClient(fixture!.environment, (client) =>
      new PostgreSqlWorldOwnerReader(client).hydrate(
        {
          tenantId: scope.tenantId,
          principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        },
        scope,
      ),
    );
    const state = stored.document.state;
    const life = state.lifecycle!.entries.find((entry) => entry.objectId === request.actorId)!;
    const keeper = state.entities.find((entry) => entry.objectId === request.actorId)!;
    const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const writeState = (next: typeof state) => {
      const encoded = encodePartitionState({ ...stored.document, state: next });
      return database.psqlQuery(
        fixture!.tools,
        fixture!.environment,
        `UPDATE clockgrove.partition_states SET document=${literal(JSON.stringify(encoded.document))}::jsonb,document_hash=${literal(encoded.documentHash)},state_hash=${literal(encoded.stateHash)} WHERE partition_id=${literal(stored.partitionId)}`,
        { viaStdin: true },
      );
    };
    // Canonical founders may predate time zero; pack actor seeds only permit nonnegative birth.
    await writeState({
      ...state,
      entities: state.entities.filter((entry) => entry.objectId !== request.actorId),
      ...(state.wellbeing === undefined
        ? {}
        : {
            wellbeing: {
              ...state.wellbeing,
              entries: state.wellbeing.entries.filter(
                (entry) => entry.objectId !== request.actorId,
              ),
            },
          }),
      lifecycle: {
        ...state.lifecycle!,
        entries: state.lifecycle!.entries.filter((entry) => entry.objectId !== request.actorId),
        lineage: [
          {
            ...life,
            bornAt: -1n,
            archetypeId: keeper.archetypeId,
            gestation: null,
            death: life.death!,
          },
        ],
      },
    });
    const retired = await world.readResidentHistory(async () => owner.credential, request, signal);
    expect(retired.status).toBe("dead");
    expect(retired.lifecycle).toEqual({
      stage: "elder",
      stageIndex: 3,
      bornAt: "-1",
      generation: 0,
    });
    expect(retired.events).toEqual([]);
    expect(retired.household).toEqual(dead.household);
    // A full lineage drops the earliest dead no living entry names: here the keeper's recorded parent,
    // in the same move that brings the keeper in. The keeper stays readable, its parent marked evicted.
    const ancestor = decodeOpaqueId("fixture.ancestor", "ObjectId");
    const deadLife = (objectId: string, diedAt: bigint) => ({
      ...life,
      objectId: decodeOpaqueId(objectId, "ObjectId"),
      parentIds: [],
      gestation: null,
      death: { diedAt: diedAt as SimTimeMs, cause: "lifespan" as const },
      archetypeId: keeper.archetypeId,
    });
    const full: typeof state = {
      ...state,
      lifecycle: {
        ...state.lifecycle!,
        entries: state.lifecycle!.entries.map((entry) =>
          entry.objectId === request.actorId ? { ...entry, parentIds: [ancestor] } : entry,
        ),
        lineage: [
          deadLife(ancestor, 0n),
          ...Array.from({ length: LIFECYCLE_MAX_LINEAGE - 1 }, (_, index) =>
            deadLife(`fixture.lineage-${String(index).padStart(4, "0")}`, 1n),
          ),
        ],
      },
    };
    const evicted = moveDeadToLineage(full);
    const moved = evicted.lifecycle!.lineage!;
    expect(moved).toHaveLength(LIFECYCLE_MAX_LINEAGE);
    expect(moved.find((entry) => entry.objectId === request.actorId)?.parentIds).toEqual([
      ancestor,
    ]);
    expect(moved.some((entry) => entry.objectId === ancestor)).toBe(false);
    await writeState(evicted);
    const orphan = await post("residents/history", player.credential, request);
    expect(orphan.status, JSON.stringify(orphan.body)).toBe(200);
    expect(decodeResidentHistory(orphan.body)).toMatchObject({
      status: "dead",
      lifecycle: "withheld",
      parentIds: [{ actorId: ancestor, status: "evicted" }],
      household: { householdId: "fixture.household" },
    });
    // Existing hourly inspector limit is 300 accesses (02_authority.sql).
    await sql(`INSERT INTO clockgrove.inspector_accesses (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject)
      SELECT ${literal(scope.tenantId)},'principal-runtime',${literal(scope.worldId)},${literal(scope.timelineId)},${literal(scope.spaceId)},'allow','served','client-view' FROM generate_series(1,300) n`);
    expect((await post("residents/history", owner.credential, request)).status).toBe(429);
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
