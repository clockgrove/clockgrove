// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Journal authorized lighthouse visitor transitions and reconstruct an anchor by
//   persona and partition sequence
import {
  createPartitionSnapshot,
  decodeForkRequest,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuntimeAuthorizationContext,
  rebuildActorCognition,
  recordWorldPerceptions,
  replayToSequence,
  sensesOf,
  verifyPartitionReplay,
  visitorsOf,
} from "@clockgrove/application";
import { decodeOpaqueId, FLASHBACK_BOUNDS } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { WorldState } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlPerceptionStore,
  PostgreSqlSnapshotStore,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
  requireVisitor,
  visitorHeard,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import startServer from "../../../packages/testkit/src/postgres.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { sharedServerVariable, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { installedChangesetCatalog } from "../src/authoring-catalog.js";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { PostgreSqlAwaySummaryReader } from "../src/observation.js";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { type RulePassState, recordCommittedRuleFirings } from "../src/rule-firings.js";
import { sceneHistory } from "../src/scene-perception-history.js";
import { describeRoom, readScenePerceptions } from "../src/scene-perceptions.js";
import { rememberLook, type TurnAudio } from "../src/turn-choices.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  withClient,
} from "./world-fixture.js";

// Summary visibility depends on cluster-wide snapshot xmin. Only this file's sequential
// cases may share this server, each with its own fresh copy of the migrated baseline.
const inheritedServer = process.env[sharedServerVariable];
let stopServer: (() => Promise<void>) | undefined;
beforeAll(async () => {
  delete process.env[sharedServerVariable];
  stopServer = await startServer();
});
afterAll(async () => {
  try {
    await stopServer?.();
  } finally {
    if (inheritedServer === undefined) delete process.env[sharedServerVariable];
    else process.env[sharedServerVariable] = inheritedServer;
  }
});

/** The visitors of a place's state replayed to one moment, for a caller who may still visit it. */
async function visitorsAt(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Parameters<typeof visitorHeard>[2],
  through: bigint,
) {
  await requireVisitor(client, authorization, scope);
  let state: WorldState | undefined;
  const artifacts = new PostgreSqlArtifactStore(client);
  const history = sceneHistory(
    client,
    authorization,
    scope,
    undefined,
    through,
    through,
    { describe: false, cues: [], artifacts },
    (reached) => (state = reached),
  );
  for await (const entry of history) throw new Error(`unexpected history: ${entry}`);
  if (state === undefined) throw new Error("no state");
  const visitors = visitorsOf(state);
  const visitor = { ...scope, principalId: authorization.principalId };
  return {
    anchor: visitors.body(visitor)?.spaceId,
    senses: sensesOf(visitors, visitor),
    possessions: visitors.held(),
    inventory: visitors.heldBy([scope.personaId]).map(({ objectId }) => objectId),
  };
}

async function observeAsReader({
  sql,
  target,
  route,
  identity,
  authorization,
}: Awaited<ReturnType<typeof visitorFixture>>) {
  await sql(
    "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE principal_id='reader'",
  );
  const { tenantId, worldId, timelineId } = target;
  const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
  const context = constructTrustedExecutionContext({
    version: 1,
    ...scope,
    ...identity,
    ...testPlayerCaller,
    roles: ["member"],
    grants: ["runtime:world-command", "runtime:world-observe"],
    privacyCeiling: authorization.privacyCeiling,
    correlationId: "speech",
    requestId: "speech",
    codeVersion: "test",
    protocolVersion: 1,
  });
  return { scope, context };
}

it("recovers audible away speech at and after a snapshot despite an earlier replay gap", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "sound");
    const { submit, sql, authorization, target, route } = world;
    const alice = await addAlice(world);
    const { scope, context } = await observeAsReader(world);
    await submit("join");
    // Place the other visitor’s actions beyond birth replay without generating thousands of unrelated events.
    const head = FLASHBACK_BOUNDS.catchUpEvents + 1;
    await sql(`UPDATE clockgrove.timeline_partitions SET head_sequence=${head};
      UPDATE clockgrove.partition_states SET covered_head_sequence=${head}`);
    await submit("alice-join", undefined, null, alice);
    await submit("before", { text: "Before" }, null, alice, "visitor.say");
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      await createPartitionSnapshot(
        authorization,
        { ...target, ...route },
        {
          snapshots: new PostgreSqlSnapshotStore(client),
          artifacts,
        },
      );
      await submit("after", { text: "After" }, null, alice, "visitor.say");
      const reader = new PostgreSqlAwaySummaryReader(client, undefined, artifacts);
      const summary = await reader.read(scope, context);
      expect(
        summary.items.map(({ category, text, sources }) => ({ category, text, sources })),
      ).toEqual([
        {
          category: "routine",
          text: "A visitor said: After",
          sources: [{ ...scope, eventId: "after:event:0" }],
        },
        {
          category: "routine",
          text: "A visitor said: Before",
          sources: [{ ...scope, eventId: "before:event:0" }],
        },
      ]);
    });
  });
});

it("names people, residents, rooms, things and promises of an away summary as the pack does", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const articles: Record<string, object> = {
      "beacon.master": { article: "the" },
      "beacon.hall": { article: "the" },
      "beacon.pilot": { name: "Selene" },
      "beacon.larder": { article: "the" },
      "beacon.cistern": { discoverBy: "touch" },
    };
    const world = await visitorFixture(fixture, undefined, undefined, false, async (source) => {
      // The pilot needs food and rest too, so the keeper can promise something to them.
      const kind = "archetypes/pilot.json";
      const pilot = decodeResource(source.resources[kind]!, kind) as { traits: object[] };
      pilot.traits.push({ id: "beacon.needs", version: 1 });
      await putResource(source, "archetypes", kind, pilot);
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        spaces: policy.spaces.map((space) => ({ ...space, ...articles[space.id] })),
        entities: policy.entities.map((item) => ({ ...item, ...articles[item.id] })),
      }));
    });
    const submit: typeof world.submit = async (key, ...rest) => {
      const result = await world.submit(key, ...rest);
      expect(
        result.outcome,
        key + JSON.stringify(result.value, (_, v) => (typeof v === "bigint" ? String(v) : v)),
      ).toBe("committed");
      return result;
    };
    const alice = await addAlice(world);
    const { scope, context } = await observeAsReader(world);
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    await submit(
      "answer",
      { actorId: "beacon.master", text: "Mind the rail." },
      null,
      alice,
      "visitor.answer",
    );
    await submit("alice-north", "north", null, alice);
    await submit("north", "north");
    const keeper = { ...alice, personaId: decodeOpaqueId("beacon.master", "WorldPersonaId") };
    const cut = async () =>
      BigInt(await world.sql("SELECT revision FROM clockgrove.partition_states"));
    const promise = { recipientId: "beacon.pilot", text: "Trim the wick", deadline: 1_000_000n };
    await submit("promise", promise, await cut(), keeper, "social.promise");
    await submit("forget", { promiseId: "promise" }, await cut(), keeper, "social.promise-break");
    await submit(
      "later",
      { targetTime: 900_000n, maxInputs: 64, maxEvents: 256 },
      await cut(),
      keeper,
      "world.advance",
    );
    await withClient(fixture.environment, async (client) => {
      const reader = new PostgreSqlAwaySummaryReader(
        client,
        undefined,
        new PostgreSqlArtifactStore(client),
      );
      const { items } = await reader.read(scope, context);
      expect([...new Set(items.map(({ text }) => text))].sort()).toEqual([
        "A visitor joined the Lighthouse hall.",
        "A visitor left the Lighthouse hall.",
        "Food at the Larder was used.",
        "Needs attention. Promise broken from the Keeper to Selene (due 1000000 ms): Trim the wick",
        "Selene chose to stay.",
        "The Keeper arrived.",
        "The Keeper chose to stay.",
        "The Keeper is looking for food at the Larder.",
        // Only touch finds the cistern.
        "The Keeper is looking for water at something.",
        "The Keeper said: Mind the rail.",
        "Water at something was used.",
      ]);
    });
  });
});

async function sceneReader(
  fixture: DatabaseFixture,
  world: Awaited<ReturnType<typeof visitorFixture>>,
) {
  const { identity } = world;
  const { scope, context } = await observeAsReader(world);
  return (cursor?: string) =>
    withClient(fixture.environment, (client) =>
      readScenePerceptions(
        client,
        new PostgreSqlWorldOwnerReader(client),
        context,
        {
          principalId: identity.principalId,
          acknowledgedRevision: null,
          connectionVersion: 1,
          audience: {
            ...scope,
            privacyClass: "public_scene",
            interest: { selection: null, conversation: false, operator: false },
          },
        },
        { describe: false, cues: [], ...(cursor ? { cursor } : {}) },
      ),
    );
}

it("binds the warning for a visible load to the pickup, player and current scene", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "falling-light");
    const { submit, identity } = world;
    const alice = await addAlice(world);
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    const action = { kind: "pickup", objectId: "beacon.chair" };
    const lift = (key: string, revision: bigint, confirmCommandId?: string, actor = identity) =>
      submit(
        key,
        { action, ...(confirmCommandId && { confirmCommandId }) },
        revision,
        actor,
        "visitor.mobility",
      );
    const warning = {
      events: [],
      value: { refusal: { code: "confirmation-required", reason: "This will bring down Hammer." } },
    };
    expect(await lift("warn", 0n)).toMatchObject(warning);
    expect(
      JSON.parse(
        await world.sql(
          "SELECT result#>'{projectionDelta,refusal}' FROM clockgrove.command_receipts WHERE command_id='warn'",
        ),
      ),
    ).toEqual({
      act: "pickup",
      code: "confirmation-required",
      rule: "Warning before bringing a load down",
    });
    expect(await lift("other", 0n, "warn", alice)).toMatchObject(warning);
    expect(
      await submit(
        "different",
        { action: { ...action, objectId: "beacon.axe-01" }, confirmCommandId: "warn" },
        0n,
        identity,
        "visitor.mobility",
      ),
    ).toMatchObject({ events: [], value: { refusal: { code: "invalid-input" } } });
    expect(
      (await submit("change", { kind: "pickup", objectId: "beacon.axe-01" }, 0n)).value.status,
    ).toBe("committed");
    expect(await lift("again", 1n, "warn")).toMatchObject(warning);
    const read = await sceneReader(fixture, world);
    const { cursor } = await read();
    const fall = await lift("yes", 1n, "again");
    expect(fall.value.status).toBe("committed");
    expect(fall.events.map(({ type }) => type)).toEqual(["visitor.mobility"]);
    expect(fall.value).toMatchObject({ eventCount: 1 });
    expect(
      JSON.parse(
        await world.sql(
          "SELECT payload FROM clockgrove.events WHERE command_id='yes' AND event_type='visitor.use'",
        ),
      ),
    ).toMatchObject({
      notice: { change: { objectId: "beacon.hammer", to: "fallen" } },
    });
    expect((await read(cursor)).frames).toContainEqual(
      expect.objectContaining({ modality: "sight", description: "Hammer falls." }),
    );
  });
});

it("sees the last light fall out of the gallery on replay", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "falling-light");
    const { submit, identity } = world;
    const alice = await addAlice(world);
    const objectId = "beacon.hammer";
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    await submit(
      "ignite",
      { action: { kind: "light", target: objectId } },
      null,
      identity,
      "visitor.sense",
    );
    await submit("take", { kind: "pickup", objectId }, 0n);
    expect((await submit("walk", "north", 1n)).value).toMatchObject({
      visitorSpaceId: "beacon.gallery",
    });
    await submit("drop", { kind: "drop", objectId }, 2n);
    const read = await sceneReader(fixture, world);
    const { cursor } = await read();
    const fall = await submit("lift", { kind: "pickup", objectId: "beacon.chair" }, 3n, alice);
    expect(fall.value.status).toBe("committed");
    expect(fall.events.map(({ type }) => type)).toEqual(["visitor.mobility"]);
    expect(fall.value).toMatchObject({ eventCount: 1 });
    expect(fall.events[0]!.payload).not.toHaveProperty("damage");
    expect(
      JSON.stringify(fall, (_, value) => (typeof value === "bigint" ? String(value) : value)),
    ).not.toContain(objectId);
    expect(
      JSON.parse(
        await world.sql(
          "SELECT payload FROM clockgrove.events WHERE command_id='lift' AND event_type='visitor.use'",
        ),
      ),
    ).toMatchObject({
      notice: { origin: "beacon.gallery", originLit: true },
    });
    const { frames } = await read(cursor);
    expect(frames).toContainEqual(
      expect.objectContaining({ modality: "sight", description: "Hammer falls." }),
    );
    expect(
      JSON.stringify(frames, (_, value) => (typeof value === "bigint" ? String(value) : value)),
    ).not.toContain("beacon.chair");
  });
});

it.each([
  ["sight", "emote"],
  ["sound", "say"],
] as const)("delivers only %s speech to an anchored listener on replay", async (modality, kind) => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, modality);
    const { submit, identity } = world;
    await submit("join");
    const read = await sceneReader(fixture, world);
    const { cursor } = await read();
    await submit("say", { text: "Hello" }, null, identity, "visitor.say");
    await submit("emote", { text: "waves" }, null, identity, "visitor.emote");
    expect((await read(cursor)).frames).toMatchObject([
      { modality, detailLevel: "full", speech: { kind, text: kind === "say" ? "Hello" : "waves" } },
    ]);
  });
});

it("records only authorized visitor transitions and resumes the replayed lighthouse anchor", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, authorization, target, route, identity } = await visitorFixture(fixture);
    const setCeiling = (ceiling: unknown) =>
      sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='${JSON.stringify(ceiling)}' WHERE principal_id='reader'`,
      );
    const publicOnly = { version: 1, allowedCategories: ["public_scene"] };
    for (const [key, ceiling] of Object.entries({
      object: { version: 1, allowedCategories: { public_scene: false } },
      unknown: { version: 1, allowedCategories: ["public_scene", "unknown"] },
      duplicate: { version: 1, allowedCategories: ["public_scene", "public_scene"] },
      version: { ...publicOnly, version: 2 },
      extra: { ...publicOnly, extra: true },
    })) {
      await setCeiling(ceiling);
      await expect(submit(key)).rejects.toThrow("You do not have permission to visit this world.");
    }
    await setCeiling(authorization.privacyCeiling);
    const joined = await submit("join");
    expect(joined.events).toMatchObject([
      { payload: { arrivals: ["beacon.master"], departures: [] } },
    ]);
    expect(joined.value).toMatchObject({
      visitorSpaceId: "beacon.hall",
      eventCount: 1,
    });
    expect((await submit("absent", "up")).value).toEqual({
      status: "refused",
      refusal: { code: "no-exit", reason: "There is no such exit here.", path: "payload" },
    });
    expect((await submit("store", "east")).value).toEqual({
      status: "refused",
      refusal: {
        code: "entry-denied",
        reason: "Only lighthouse staff may enter the oil store.",
        path: "payload",
      },
    });
    const north = await submit("walk", "north");
    // An act chosen in the hall is refused, under the lock, to a visitor who has left it.
    const chosenIn = (key: string, room: string) =>
      submit(
        key,
        "north",
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        decodeOpaqueId(room, "SpaceId"),
      );
    expect((await chosenIn("chosen-hall", "beacon.hall")).value).toEqual({
      status: "refused",
      refusal: { code: "scene-changed", reason: expect.any(String), path: "payload" },
    });
    expect((await chosenIn("chosen-gallery", "beacon.gallery")).value).toMatchObject({
      refusal: { code: "no-exit" },
    });
    expect(north.events).toMatchObject([
      {
        type: "VisitorTransition",
        attribution: {
          principalId: "reader",
          worldMembershipId: "reader-member",
          personaId: "reader-persona",
          authorityDecisionId: "authority:walk",
        },
        payload: {
          kind: "moved",
          departures: ["beacon.master"],
          arrivals: ["beacon.pilot"],
          fromSpaceId: "beacon.hall",
          exit: "north",
          spaceId: "beacon.gallery",
        },
      },
    ]);
    expect(
      await sql(
        "SELECT outcome FROM clockgrove.authority_decisions WHERE authority_decision_id='authority:walk'",
      ),
    ).toBe("allow");
    const tower = await submit("climb", "up");
    expect(tower.value).toMatchObject({ visitorSpaceId: "beacon.tower" });
    expect(await submit("walk", "north")).toEqual(north);
    expect((await submit("resume")).value).toMatchObject({
      visitorSpaceId: "beacon.tower",
      eventCount: 0,
    });
    const replay = (through: bigint) =>
      withClient(fixture.environment, (client) =>
        visitorsAt(client, authorization, { ...target, ...route, ...identity }, through),
      ).then(({ anchor }) => anchor);
    expect(await replay(north.events[0]!.partitionSequence)).toBe("beacon.gallery");
    expect(await replay(tower.events[0]!.partitionSequence)).toBe("beacon.tower");
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='reader'",
    );
    await expect(submit("forbidden")).rejects.toThrow(
      "You do not have permission to visit this world.",
    );
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command'] WHERE principal_id='reader'",
    );
    expect(await replay(tower.events[0]!.partitionSequence)).toBe("beacon.tower");
    await sql(
      `UPDATE clockgrove.worlds SET lifecycle_status='archived' WHERE tenant_id='${target.tenantId}' AND world_id='${target.worldId}'`,
    );
    await expect(replay(tower.events[0]!.partitionSequence)).rejects.toThrow(
      "You do not have permission to visit this world.",
    );
    expect(
      await sql("SELECT count(*) FROM clockgrove.events WHERE event_type='VisitorTransition'"),
    ).toBe("3");
  });
});

it("journals sensory refusals for grouped and undiscovered visitor use targets", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, identity } = await visitorFixture(fixture, "sensory-targets");
    await submit("join");
    for (const [targetId, code, reason] of [
      ["beacon.glass", "group", "You cannot tell glasses apart in the light."],
      ["beacon.desk", "unknown-target", "Try listening or feeling around here."],
    ] as const) {
      const input = { toolId: "beacon.hammer", targetId, use: "strike" };
      expect((await submit(code, input, 0n, identity, "visitor.use")).value).toMatchObject({
        status: "refused",
        refusal: { code, reason },
      });
    }
    const result = await submit(
      "referee",
      { toolId: "beacon.desk", targetId: "beacon.glass", action: "Strike the glass" },
      0n,
      identity,
      "visitor.referee",
    );
    expect(result.events).toEqual([]);
    expect(result.value).toEqual({
      status: "refused",
      refusal: {
        code: "group",
        path: "payload",
        reason: "You cannot tell glasses apart in the light.",
      },
    });
    expect(
      await sql(
        "SELECT command_id,reason_code FROM clockgrove.authority_decisions WHERE outcome='deny' ORDER BY command_id",
      ),
    ).toBe("group|group\nreferee|group\nunknown-target|unknown-target");
  });
});

async function addAlice({ sql, target }: Awaited<ReturnType<typeof visitorFixture>>) {
  const alice = {
    principalId: decodeOpaqueId("alice", "PrincipalId"),
    worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
    personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
  };
  await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
  return alice;
}

it("settles private hearings with the act and replays each listener at the requested cut", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "dark");
    const { submit, identity, authorization, target, route, sql } = world;
    const alice = await addAlice(world);
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    // Joining warmed the installed pack. Start a fresh runtime and share it across both looks.
    vi.resetModules();
    const { PostgreSqlCommandOwner: LookOwner } = await import("../src/world-commands.js");
    const replayRanges: unknown[] = [];
    const projectionReads: string[] = [];
    const guestLook = () =>
      withClient(fixture.environment, (client) => {
        const { tenantId, worldId, timelineId } = target;
        const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
        return new LookOwner({
          query(text, values) {
            if (text.includes("pack_artifact_resources")) projectionReads.push("resources");
            if (text.includes("authoring_declarations")) projectionReads.push("facts");
            if (text.includes("event_type='visitor.hearing'")) projectionReads.push("hearings");
            if (text.includes("SELECT partition_sequence, NULL, NULL, event_bytes"))
              replayRanges.push(values?.slice(3));
            return client.query(text, values);
          },
        }).look(
          scope,
          constructTrustedExecutionContext({
            version: 1,
            ...scope,
            ...identity,
            ...testPlayerCaller,
            roles: ["world-guest"],
            grants: ["runtime:world-command"],
            privacyCeiling: authorization.privacyCeiling,
            correlationId: "look",
            requestId: "look",
            codeVersion: "test",
            protocolVersion: 1,
          }),
        );
      });
    expect(await guestLook()).toMatchObject({ exits: [], enterable: [] });
    expect(replayRanges.length).toBeGreaterThan(0);
    expect(projectionReads.splice(0)).toEqual(["resources", "facts", "hearings"]);
    replayRanges.length = 0;
    expect(await guestLook()).toMatchObject({ exits: [], enterable: [] });
    expect(replayRanges).toEqual([]);
    expect(projectionReads).toEqual(["hearings"]);
    expect((await submit("lost", "north")).value).toMatchObject({
      refusal: { code: "too-dark", reason: "It is too dark to find that way." },
    });
    const pickup = (objectId: string) => ({ kind: "pickup", objectId });
    expect((await submit("guess", pickup("Axe"), 0n)).value).toMatchObject({
      refusal: { code: "unknown-target", reason: "Try listening or feeling around here." },
    });
    const sense = (key: string, action: object) =>
      submit(key, { action }, null, identity, "visitor.sense");
    expect((await sense("hear", { kind: "listen" })).value).toMatchObject({
      found: [{ id: "visitor-object-9", name: "Axe" }],
    });
    expect((await submit("take", pickup("visitor-object-9"), 0n)).value).toMatchObject({
      inventory: ["visitor-object-9"],
    });
    const lamp = "beacon.hammer";
    const holding = { inventory: ["visitor-object-9", lamp] };
    const dropped = { inventory: ["visitor-object-9"] };
    const drop = { kind: "drop", objectId: lamp };
    expect((await submit("pick", pickup(lamp), 1n)).value).toMatchObject(holding);
    expect((await submit("lost-with-lamp", "north")).value).toMatchObject({
      refusal: { code: "too-dark", reason: "It is too dark to find that way. Light Hammer." },
    });
    expect((await submit("drop", drop, 2n)).value).toMatchObject(dropped);
    expect((await submit("reclaim-dark", pickup(lamp), 3n)).value).toMatchObject(holding);
    expect((await submit("set-down", drop, 4n)).value).toMatchObject(dropped);
    const light = () => sense("ignite", { kind: "light", target: lamp });
    const lit = await light();
    const stop = {
      kind: "sound-stopped",
      text: "The hum stops.",
      cause: "ignite",
      act: "light",
      eventId: "ignite:event:2",
    };
    expect(lit).toMatchObject({ events: [], value: { eventCount: 0, soundChanges: [stop] } });
    expect((await submit("group", pickup("Chair"), 5n)).value).toMatchObject({
      refusal: { code: "group", reason: "You cannot tell glasses apart in the light." },
    });
    for (const [toolId, code] of [
      ["beacon.chair", "group"],
      [lamp, "unavailable"],
    ] as const) {
      const input = { toolId, targetId: "beacon.desk", action: "Strike the desk" };
      expect(
        (await submit(`referee-${code}`, input, 5n, identity, "visitor.referee")).value,
      ).toMatchObject({
        status: "refused",
        refusal: { code },
      });
    }
    const carried = await submit("reclaim", pickup(lamp), 5n);
    expect(carried.value).toMatchObject(holding);
    expect((await submit("out", "north", 6n)).value).toMatchObject({
      visitorSpaceId: "beacon.gallery",
    });
    expect((await submit("back", "south", 7n)).value).toMatchObject({
      visitorSpaceId: "beacon.hall",
    });
    const resume = {
      kind: "sound-returned",
      text: "The hum returns.",
      cause: "snuff",
      act: "extinguish",
      eventId: "snuff:event:2",
    };
    expect((await sense("snuff", { kind: "extinguish", target: lamp })).value).toMatchObject({
      soundChanges: [resume],
    });
    expect(await guestLook()).toMatchObject({
      exits: [{ name: "north", to: "beacon.gallery", destination: "Chart gallery" }],
      enterable: ["north"],
    });
    expect((await submit("remember", "north", 8n)).value).toMatchObject({
      visitorSpaceId: "beacon.gallery",
    });
    expect(await light()).toEqual(lit);
    const end = BigInt(await sql("SELECT max(partition_sequence) FROM clockgrove.events"));
    await withClient(fixture.environment, async (client) => {
      const scope = { ...target, ...route };
      const read = async (actor: typeof identity, through: bigint) => {
        const reader = { ...authorization, principalId: actor.principalId };
        const { senses } = await visitorsAt(client, reader, { ...scope, ...actor }, through);
        const heard = await visitorHeard(client, reader, { ...scope, ...actor }, through);
        return { senses, soundChanges: heard.map(({ change }) => change) };
      };
      const discoveries = [
        { kind: "discovered", personaId: "reader-persona", objectId: "beacon.axe-01" },
      ];
      const darkHall = { name: "Darkness", light: "dark", spaceId: "beacon.hall", exits: [] };
      expect(await read(identity, carried.events[0]!.partitionSequence)).toEqual({
        senses: {
          places: [darkHall],
          burning: [lamp],
          discoveries,
          shown: ["beacon.axe-01"],
          crossings: [],
        },
        soundChanges: [stop],
      });
      expect(await read(identity, end)).toEqual({
        senses: {
          burning: [],
          discoveries,
          shown: ["beacon.axe-01"],
          places: [
            {
              ...darkHall,
              name: "Lighthouse hall",
              exits: [
                { name: "north", to: "beacon.gallery" },
                { name: "east", to: "beacon.store" },
              ],
            },
            {
              name: "Chart gallery",
              spaceId: "beacon.gallery",
              light: "ambient",
              exits: [
                { name: "south", to: "beacon.hall" },
                { name: "up", to: "beacon.tower" },
              ],
            },
          ],
          crossings: [
            {
              kind: "moved",
              personaId: "reader-persona",
              fromSpaceId: "beacon.hall",
              spaceId: "beacon.gallery",
              exit: "north",
            },
            {
              kind: "moved",
              personaId: "reader-persona",
              fromSpaceId: "beacon.gallery",
              spaceId: "beacon.hall",
              exit: "south",
            },
          ],
        },
        soundChanges: [stop, resume],
      });
      expect(await read(alice, end)).toEqual({
        senses: { places: [darkHall], burning: [], discoveries: [], crossings: [] },
        soundChanges: [
          { kind: stop.kind, text: stop.text, eventId: expect.stringMatching(/^hearing:\d+$/) },
          { kind: resume.kind, text: resume.text, eventId: expect.stringMatching(/^hearing:\d+$/) },
        ],
      });
      const verifier = {
        ...authorization,
        principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
      };
      const replay = await verifyPartitionReplay(
        verifier,
        scope,
        "exact",
        perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), verifier),
      );
      expect(replay.mismatches).toEqual([]);
    });

    await submit("return", "south", 9n);
    await sense("relight", { kind: "light", target: lamp });
    const axe = "visitor-object-9";
    expect((await submit("expose", { kind: "drop", objectId: axe }, 10n)).value).toMatchObject({
      inventory: [lamp],
    });
    expect((await submit("collect", pickup(axe), 11n, alice)).value).toMatchObject({
      inventory: [axe],
    });
  });
});

it("a sound change keeps the exit it was heard through after its silent source is carried elsewhere", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "carried-hum");
    const { submit } = world;
    const alice = await addAlice(world);
    const { scope, context } = await observeAsReader(world);
    const look = () =>
      withClient(fixture.environment, (client) =>
        new PostgreSqlCommandOwner(client).look(scope, context),
      );
    // The reader stands between the hall, south, and the tower, up. The hum is a thing in the hall.
    await submit("join");
    await submit("north", "north", 0n);
    await submit("alice-join", undefined, null, alice);
    const from = (exit: string) => ({
      heard: [{ sound: "A low hum.", text: "A low hum.", exit }],
    });
    expect(await look()).toMatchObject(from("south"));
    const target = "beacon.hammer";
    await submit("ignite", { action: { kind: "light", target } }, null, alice, "visitor.sense");
    const stop = {
      kind: "sound-stopped",
      text: "The hum stops.",
      eventId: expect.stringMatching(/^hearing:\d+$/),
      sound: "A low hum.",
      exit: "south",
    };
    expect(await look()).toMatchObject({ heard: [], soundChanges: [stop] });
    // Alice carries it, still silent, past the reader and up to the tower.
    await submit("take", { kind: "pickup", objectId: "beacon.axe-01" }, 0n, alice);
    await submit("alice-north", "north", 1n, alice);
    const up = await submit("alice-up", "up", 2n, alice);
    expect(up.value).toMatchObject({ visitorSpaceId: "beacon.tower" });
    expect(await look()).toMatchObject({ heard: [], soundChanges: [stop] });
    // Put out, it hums again from where it is now; the stop stays where it was heard.
    const snuff = { action: { kind: "extinguish", target } };
    await submit("alice-down", "down", 3n, alice);
    await submit("alice-south", "south", 4n, alice);
    await submit("snuff", snuff, null, alice, "visitor.sense");
    expect(await look()).toMatchObject({
      ...from("south"),
      soundChanges: [
        stop,
        {
          kind: "sound-returned",
          text: "The hum returns.",
          eventId: expect.stringMatching(/^hearing:\d+$/),
          exit: "south",
        },
      ],
    });
  });
});

it("journals the return of a sound when a physical command covers a loose flame", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    // The shared lighthouse chest stands open, which lets the flame keep shining.
    const { submit, identity, sql } = await visitorFixture(
      fixture,
      "dark",
      undefined,
      false,
      async (source) => {
        await editVisitorPolicy(source, (policy) => ({
          ...policy,
          mobility: {
            ...policy.mobility,
            archetypes: policy.mobility!.archetypes.map((kind) =>
              kind.id === "beacon.chest-kind" ? { ...kind, container: { open: false } } : kind,
            ),
          },
        }));
      },
    );
    await submit("join");
    const objectId = "beacon.hammer";
    await submit(
      "ignite",
      { action: { kind: "light", target: objectId } },
      null,
      identity,
      "visitor.sense",
    );
    const covered = await submit(
      "cover",
      { objectId, containerId: "beacon.chest" },
      0n,
      identity,
      "containment.put",
    );
    expect(covered.value).toMatchObject({
      eventCount: 1,
      soundChanges: [
        {
          kind: "sound-returned",
          text: "The hum returns.",
          cause: "cover",
          act: "placeInContainer",
          eventId: "cover:event:1",
        },
      ],
    });
    expect(
      await sql(
        "SELECT event_id FROM clockgrove.events WHERE command_id='cover' AND event_type='visitor.hearing'",
      ),
    ).toBe("cover:event:1");
  });
});

it("journals pickup, carrying and drop under the installed policies and replays the physical cut", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture);
    const { sql, submit, authorization, target, route, identity, policy } = world;
    await submit("join");
    const pickup = (objectId: string) => ({ kind: "pickup", objectId });
    expect((await submit("desk", pickup("beacon.desk"), 0n)).value).toMatchObject({
      refusal: { code: "anchored" },
    });
    const alice = await addAlice(world);
    const missing = {
      refusal: { code: "invalid-input", path: "command.expected.partitionRevision" },
    };
    expect((await submit("missing", pickup("beacon.hammer"))).value).toMatchObject(missing);
    await submit("hammer", pickup("beacon.hammer"), 0n);
    expect((await submit("missing-carry", "north")).value).toMatchObject(missing);
    const object = { objectId: "beacon.hammer" };
    const held = { refusal: { code: "precondition-failed", check: "containment.possession" } };
    expect(
      (
        await submit(
          "stash",
          { ...object, containerId: "beacon.chest" },
          1n,
          identity,
          "containment.put",
        )
      ).value,
    ).toMatchObject(held);
    expect(
      (await submit("retire", { ...object, disposition: "discard" }, 1n, identity, "object.retire"))
        .value,
    ).toMatchObject(held);
    const gift = {
      kind: "give",
      objectId: "beacon.hammer",
      recipient: { kind: "persona", personaId: alice.personaId },
    };
    expect((await submit("absent", gift, 1n)).value).toMatchObject({ refusal: { code: "absent" } });
    await submit("alice-join", undefined, null, alice);
    await sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":{"public_scene":false}}' WHERE principal_id='alice'`,
    );
    expect((await submit("malformed", gift, 1n)).value).toMatchObject({
      refusal: { code: "absent" },
    });
    await sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='${JSON.stringify(authorization.privacyCeiling)}' WHERE principal_id='alice'`,
    );
    const offered = (await submit("present", gift, 1n)).value;
    expect(offered).toMatchObject({ inventory: ["beacon.hammer"] });
    expect(
      (
        await submit(
          "accept",
          { kind: "accept-gift", giftId: (offered as { giftId?: string }).giftId },
          2n,
          alice,
        )
      ).value,
    ).toMatchObject({ inventory: ["beacon.hammer"] });
    expect(
      (
        await submit(
          "keeper",
          { ...gift, recipient: { kind: "character", objectId: "beacon.master" } },
          3n,
          alice,
        )
      ).value,
    ).toMatchObject({ inventory: [] });
    await submit("alice-walk", "north", null, alice);
    const chair = await submit("chair", pickup("beacon.chair"), 4n);
    expect(chair.value).toMatchObject({ inventory: ["beacon.chair"] });
    expect((await submit("blocked", "north", 5n)).value).toMatchObject({
      refusal: { code: "space-only" },
    });
    await submit("drop-chair", { kind: "drop", objectId: "beacon.chair" }, 5n);
    const objectId = "beacon.axe-01";
    const picked = await submit("pick", pickup(objectId), 6n);
    expect(await submit("pick", pickup(objectId), 6n)).toEqual(picked);
    const containerId = "beacon.chest";
    const placed = await submit("put", { kind: "placeInContainer", objectId, containerId }, 7n);
    expect(placed.value).toMatchObject({ inventory: [] });
    expect(
      (await submit("take", { kind: "removeFromContainer", objectId, containerId }, 8n)).value,
    ).toMatchObject({ inventory: [objectId] });
    const crossed = await submit("carry", "north", 9n);
    expect(crossed.events[1]).toMatchObject({
      type: "visitor.mobility",
      payload: { kind: "crossSpace", objectIds: [objectId], action: { spaceId: "beacon.gallery" } },
    });
    const dropped = await submit("drop", { kind: "drop", objectId }, 10n);
    expect(dropped.value).toMatchObject({ inventory: [] });
    const revision = BigInt((dropped.value as { revision: string }).revision);
    await expect(submit("stale", pickup(objectId), revision - 1n, alice)).rejects.toThrow();
    expect((await submit("reclaim", pickup(objectId), revision, alice)).value).toMatchObject({
      inventory: [objectId],
    });
    const climb = await submit("climb", "up", revision + 1n, alice);
    expect(
      (await submit("private", { kind: "drop", objectId }, revision + 2n, alice)).value,
    ).toMatchObject({
      refusal: {
        code: "policy-denied",
        reason: "Visitors cannot drop carried objects here.",
      },
    });
    expect(
      await sql(
        "SELECT result->'projectionDelta' FROM clockgrove.command_receipts WHERE command_id='private'",
      ).then(JSON.parse),
    ).toMatchObject({
      binding: { policyId: "private-lantern-room", policyVersion: "3", rule: "drop" },
      diagnostic: "Visitors cannot drop carried objects here under private-lantern-room@3.",
      refusal: { act: "drop", code: "policy-denied", rule: "Visitor action policy" },
    });
    expect(
      await sql(
        `SELECT command_id,attribution->>'personaId',outcome,inputs#>>'{mobility,kind}',inputs#>>'{mobility,objectIds,0}',inputs#>>'{mobility,versions,-1,policyId}',inputs#>>'{mobility,versions,-1,policyVersion}' FROM clockgrove.authority_decisions WHERE command_id IN ('pick','carry','drop','private') ORDER BY command_id`,
      ),
    ).toBe(
      [
        "carry|reader-persona|allow|crossSpace|beacon.axe-01|lighthouse|1",
        "drop|reader-persona|allow|drop|beacon.axe-01|lighthouse|1",
        "pick|reader-persona|allow|pickup|beacon.axe-01|lighthouse|1",
        "private|alice-persona|deny|drop|beacon.axe-01|private-lantern-room|3",
      ].join("\n"),
    );
    await withClient(fixture.environment, async (client) => {
      const scope = { ...target, ...route, ...identity };
      const history = sceneHistory(
        client,
        authorization,
        scope,
        undefined,
        dropped.events[0]!.partitionSequence,
        climb.events[0]!.partitionSequence,
        { describe: false, cues: [] },
      );
      expect((await history.next()).value).toMatchObject({
        event: { commandId: "reclaim" },
        state: { revision: revision + 1n },
      });
      const entry = (await history.next()).value;
      expect(entry).toMatchObject({
        event: { commandId: "climb" },
        state: {
          revision: revision + 1n,
          entities: expect.arrayContaining([
            expect.objectContaining({ objectId, spaceId: "beacon.gallery" }),
          ]),
        },
      });
      if (!entry) throw new Error("missing climb");
      const room = describeRoom(
        entry.state,
        decodeOpaqueId("beacon.gallery", "SpaceId"),
        policy,
        (await visitorsAt(client, authorization, scope, entry.event.partitionSequence)).possessions,
      );
      expect(room?.entities.map((entity) => entity.id)).toEqual(["beacon.pilot"]);
      expect(
        (await visitorsAt(client, authorization, scope, crossed.events[1]!.partitionSequence))
          .inventory,
      ).toEqual([objectId]);
      expect(
        (await visitorsAt(client, authorization, scope, dropped.events[0]!.partitionSequence))
          .inventory,
      ).toEqual([]);
      const ports = {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      };
      const replay = await verifyPartitionReplay(authorization, scope, "exact", ports);
      expect(replay.mismatches).toEqual([]);

      const reached: { state?: RulePassState } = {};
      const owner = { reached, submit: () => Promise.reject(new Error("unexpected rule command")) };
      const pass = (partitionSequence: bigint) =>
        recordCommittedRuleFirings(
          client,
          ports.artifacts,
          { scope, partitionSequence },
          owner,
          false,
        );
      const coveredSequence = picked.events[0]!.partitionSequence;
      for (let remaining = coveredSequence; remaining > 0n; remaining--) {
        if (!(await pass(coveredSequence)).continue) break;
      }
      const packHash = await sql("SELECT content_hash FROM clockgrove_birth.pack_installations");
      const { state } = await replayToSequence(
        authorization,
        scope,
        coveredSequence,
        packHash,
        ports,
      );
      reached.state = { scope, line: scope.timelineId, packHash, coveredSequence, state };
      const through = placed.events[0]!.partitionSequence;
      expect(await pass(through)).toEqual({ continue: false });
      expect(reached.state.coveredSequence).toBe(through);
      expect(reached.state.state.revision).toBe(state.revision + 1n);
      expect(
        reached.state.state.entities.find((entity) => entity.objectId === objectId)?.containment
          ?.containerId,
      ).toBe(containerId);
    });
  });
});

it("preserves perception citations across a pickup in cognition rebuild and gap recovery", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, provisioned, target, route } = await visitorFixture(fixture);
    const { world } = provisioned;
    const authorization = {
      tenantId: target.tenantId,
      principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
      privacyCeiling: provisioned.authorization.privacyCeiling,
    };
    const scope = { ...target, ...route };
    await submit("join");
    await submit("pick", { kind: "pickup", objectId: "beacon.hammer" }, 0n);
    const actor = "beacon.master";
    const policy = {
      policyVersion: "beacon.sight@1",
      actors: [actor],
      modality: "sight",
      modalities: {},
      policy: {
        version: 3,
        access: [],
        attention: [],
        viewers: [],
        subscribers: [],
        occlusions: [],
        modalities: [{ modality: "sight", range: 20000 }],
      },
    };
    await withClient(fixture.environment, async (client) => {
      const live = await executeWorldCommand(
        commandRequest(provisioned, {
          ...advanceCommand(world, "walk", 0n, 1n),
          type: "movement.start",
          payload: {
            schemaVersion: 1,
            objectId: actor,
            unitsPerSecond: 1000n,
            destination: {
              kind: "pose",
              pose: { frameId: "frame-hall", frameVersion: 1, coordinates: [20n, 30n] },
            },
          },
        }),
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
        },
      );
      const ports = {
        store: new PostgreSqlPerceptionStore(client),
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      };
      const through = live.events.at(-1)!.partitionSequence;
      const rebuilt = await rebuildActorCognition(
        authorization,
        scope,
        policy,
        actor,
        through,
        ports,
      );
      const citations = [
        { sourceEventId: "join:event:0", sourceRevision: 0 },
        { sourceEventId: live.events[0]!.eventId, sourceRevision: 2 },
        { sourceEventId: live.events[1]!.eventId, sourceRevision: 3 },
        { sourceEventId: live.events[2]!.eventId, sourceRevision: 4 },
      ];
      expect(rebuilt.drafts.filter((draft) => draft.type === "PerceptionRecorded")).toMatchObject(
        citations.map((payload) => ({ payload })),
      );
      await recordWorldPerceptions(authorization, scope, policy, undefined, ports);
      expect(
        JSON.parse(
          await sql(
            `SELECT json_agg(payload ORDER BY actor_sequence) FROM clockgrove.cognitive_events
           WHERE event_type='PerceptionRecorded' AND actor_id='beacon.master'`,
          ),
        ),
      ).toMatchObject(citations);
    });
  });
});

it("keeps inherited inventory, containment and visitor anchors local to the fork cut", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, target, route, identity, authorization } = await visitorFixture(fixture);
    const { tenantId, worldId, timelineId } = target;
    const { spaceId, partitionId } = route;
    const objectId = "beacon.hammer";
    const containerId = "beacon.chest";
    await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command','runtime:world-observe','runtime:world-author'],
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition"]}' WHERE principal_id='reader'`);
    await submit("join");
    const pick = await submit("pick", { kind: "pickup", objectId }, 0n);
    const cut = pick.events[0]!.partitionSequence;
    const member = {
      version: 1,
      tenantId,
      worldId,
      spaceId,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe", "runtime:world-author"],
      correlationId: "preview",
      requestId: "preview",
      codeVersion: "test",
      protocolVersion: 1,
    };
    const branch = await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const owner = { submit: () => Promise.reject(new Error("unexpected rule command")) };
      for (let remaining = cut; remaining > 0n; remaining--) {
        const pass = await recordCommittedRuleFirings(
          client,
          artifacts,
          { scope: { ...target, ...route }, partitionSequence: cut },
          owner,
          false,
        );
        if (!pass.continue) break;
      }
      const author = constructTrustedExecutionContext({
        ...member,
        timelineId,
        privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
      });
      const branches = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
      const fork = async (forkRequestId: string) => {
        const { branchTimelineId } = await new PostgreSqlTimelineForks(client, { artifacts }).fork(
          author,
          decodeForkRequest({
            version: 1,
            tenantId,
            worldId,
            parentTimelineId: timelineId,
            forkRequestId,
          }),
        );
        const scope = {
          tenantId,
          worldId,
          timelineId: decodeOpaqueId(branchTimelineId, "TimelineId"),
          partitionId,
        };
        await branches.materialize(
          constructTrustedExecutionContext({
            ...member,
            timelineId: scope.timelineId,
            privacyCeiling: authorization.privacyCeiling,
          }),
          scope,
        );
        return { ...scope, spaceId };
      };
      // A rejected changeset blocks subsequent authoring on its branch.
      for (const operation of [
        {
          opId: "relocate",
          action: "move",
          entityId: { id: objectId },
          toSpaceId: { id: "beacon.gallery" },
          toLocationId: null,
          occupancy: null,
        },
        {
          opId: "strip",
          action: "remove",
          target: "component",
          id: { id: `${objectId}/clockgrove.containment@1` },
        },
      ]) {
        const targetBranch = await fork(operation.opId);
        const catalog = installedChangesetCatalog(
          await new PostgreSqlWorldOwnerReader(client).installedAuthoringResources(
            author,
            targetBranch,
          ),
          { commands: [], commandEffects: [] },
        );
        const result = await applyBranchChangeset(
          client,
          branches,
          constructTrustedExecutionContext({ ...author, requestId: operation.opId }),
          targetBranch,
          {
            changesetId: operation.opId,
            source: { kind: "hand-authored", authorRef: author.principalId },
            base: { timelineId, heads: [{ partitionId, revision: 1n }] },
            intentSummary: operation.opId,
            requiredGrants: [{ grant: "world.author.entities" }],
            assumptions: [],
            questions: [],
            expectedEffects: [],
            risks: [],
            compiler: { name: "hand", version: "1" },
            operations: [operation],
          },
          catalog,
        );
        expect(result).toMatchObject({
          status: "apply_failed",
          commands: [
            {
              receipt: {
                status: "rejected",
                result: { value: { refusal: { check: "containment.possession" } } },
              },
            },
          ],
        });
      }
      return (await fork("preview")).timelineId;
    });
    const preview = (key: string, input: object, revision: bigint, ordinary?: string) =>
      submit(key, input, revision, identity, ordinary, branch);
    const inventory = (id: typeof timelineId, through: bigint) =>
      withClient(fixture.environment, (client) =>
        visitorsAt(
          client,
          authorization,
          { ...target, ...route, ...identity, timelineId: id },
          through,
        ),
      ).then(({ inventory }) => inventory);
    expect(
      (await preview("edit", { objectId, containerId }, 1n, "containment.put")).value,
    ).toMatchObject({ refusal: { check: "containment.possession" } });
    const put = await preview("put", { kind: "placeInContainer", objectId, containerId }, 1n);
    expect(put.value).toMatchObject({ inventory: [] });
    expect(await inventory(timelineId, cut)).toEqual([objectId]);
    const dropped = await submit("live-drop", { kind: "drop", objectId }, 1n);
    await submit("live-walk", "north");
    expect(
      (await preview("take", { kind: "removeFromContainer", objectId, containerId }, 2n)).value,
    ).toMatchObject({ inventory: [objectId] });
    const drop = await preview("preview-drop", { kind: "drop", objectId }, 3n);
    const end = drop.events[0]!.partitionSequence;
    await withClient(fixture.environment, async (client) => {
      const scope = { ...target, ...route, ...identity, timelineId: branch };
      expect((await visitorsAt(client, authorization, scope, end)).anchor).toBe("beacon.hall");
      expect((await visitorsAt(client, authorization, scope, cut)).possessions).toMatchObject([
        { objectId, holder: { kind: "persona", personaId: identity.personaId } },
      ]);
    });
    expect(await inventory(branch, cut)).toEqual([objectId]);
    expect(await inventory(branch, end)).toEqual([]);
    expect(await inventory(timelineId, dropped.events[0]!.partitionSequence)).toEqual([]);
    expect((await submit("live-return", "south")).value).toMatchObject({
      visitorSpaceId: "beacon.hall",
    });
    expect((await submit("live-pick", { kind: "pickup", objectId }, 2n)).value).toMatchObject({
      inventory: [objectId],
    });
    expect(await inventory(branch, end)).toEqual([]);
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-author'] WHERE principal_id='reader'",
    );
    await expect(inventory(branch, end)).rejects.toThrow(
      "You do not have permission to visit this world.",
    );
  });
});

it("consumes each place's door sightings once across crossings and late looks", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "places");
    const { scope, context } = await observeAsReader(world);
    const [below, above] = (
      await world.sql(
        "SELECT string_agg(partition_id, ',' ORDER BY space_id) FROM clockgrove.timeline_partitions",
      )
    ).split(",");
    expect(below).toBeTruthy();
    expect(above).toBeTruthy();
    await withClient(fixture.environment, async (client) => {
      const answer = { guestId: world.identity.personaId, moves: 0 };
      const look = (partitionId: string, doorSequence: string, audio: TurnAudio) =>
        rememberLook(client, scope, context, { answer, partitionId, doorSequence }, audio);
      const cue = async (partitionId: string, doorSequence: string) =>
        (await look(partitionId, doorSequence, "clip")).door;
      expect(await cue(below!, "100")).toBe(true);
      expect(await cue(above!, "0")).toBe(false);
      expect(await cue(below!, "100")).toBe(false);
      expect(await cue(above!, "4")).toBe(true);
      expect(await cue(below!, "99")).toBe(false);
      expect(await cue(below!, "100")).toBe(false);
      expect((await look(above!, "5", undefined)).door).toBe(true);
      expect(await cue(below!, "100")).toBe(true);
      expect(await cue(above!, "5")).toBe(false);

      // Destination radio cannot play a sighting first read on departure.
      answer.moves++;
      expect(await look(above!, "6", undefined)).toMatchObject({ door: true, radioDoor: false });
      expect((await look(above!, "6", "radio")).radioDoor).toBe(false);
      expect(await cue(above!, "6")).toBe(true);
      expect(await cue(above!, "6")).toBe(false);
    });
  });
});
