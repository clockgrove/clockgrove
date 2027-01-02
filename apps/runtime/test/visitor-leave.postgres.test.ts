// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A visitor leaves the world from any place, what they held lies there for another to take, they are nowhere until they join again at the entry, and a world with a player limit refuses a join while it is full, counting people who share a persona apart and leaving each what they hold elsewhere, alike on today's journal and on a place's memory
import { isPlaced, type WorldCommandResult } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { visitorsOf } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldOwnerReader,
  presentVisitors,
} from "@clockgrove/persistence";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

type World = Awaited<ReturnType<typeof visitorFixture>>;
const person = (name: string) => ({
  principalId: decodeOpaqueId(name, "PrincipalId"),
  worldMembershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
  personaId: decodeOpaqueId(`${name}-persona`, "WorldPersonaId"),
});
const [reader, alice, carol] = [person("reader"), person("alice"), person("carol")];
/** Someone else in alice's persona. */
const twin = { ...carol, personaId: alice.personaId };
const HELD = ["beacon.axe-01", "beacon.hammer"];

/** Plays the claim; each act's answer, without wall times, for the other journal to match. */
async function play(fixture: DatabaseFixture, world: World, journal?: PostgreSqlPlaceJournal) {
  const { sql, submit, authorization, target, route } = world;
  const admit = async ({ principalId: name, personaId }: typeof alice) =>
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${name}') ON CONFLICT DO NOTHING;
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at,pending_entry)
      SELECT tenant_id,world_id,timeline_id,space_id,'${name}','${name}-member','${personaId}',roles,grants,privacy_ceiling,now(),'{"previous":null,"digest":null}'
        FROM clockgrove.world_memberships WHERE principal_id='reader'`);
  await admit(alice);
  await admit(twin);
  const answers: WorldCommandResult[] = [];
  const revision = async () =>
    BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
  const act = async (by: typeof reader, input?: string | object, type?: string) => {
    const at = input === undefined || type ? null : await revision();
    const answer = await submit(`act-${answers.length}`, input, at, by, type, undefined, journal);
    answers.push(answer);
    return answer.value.status === "refused" ? answer.value.refusal : answer.value;
  };
  const leave = (by: typeof reader) => act(by, {}, "visitor.leave");
  const head = async () =>
    BigInt(await sql("SELECT covered_head_sequence FROM clockgrove.partition_states"));
  const scope = { ...target, partitionId: route.partitionId, spaceId: route.spaceId };

  expect(await leave(reader)).toMatchObject({ code: "not-joined" });
  await act(reader);
  for (const objectId of HELD) await act(reader, { kind: "pickup", objectId });
  await act(alice);
  expect(await act(twin)).toMatchObject({
    code: "world-full",
    reason: "This world has no room for another player.",
  });
  // Only Alice's membership survives. Her twin needs a new admission after the full-world refusal.
  expect(
    await sql(`SELECT principal_id FROM clockgrove.world_memberships
    WHERE principal_id IN ('alice','carol') AND pending_entry IS NULL`),
  ).toBe("alice");
  expect(
    await sql("SELECT count(*) FROM clockgrove.world_memberships WHERE pending_entry IS NOT NULL"),
  ).toBe("0");
  await admit(twin);
  // Resuming works while the world is full.
  expect(await act(alice)).toMatchObject({ status: "committed" });
  for (const by of [reader, alice]) for (const exit of ["north", "up"]) await act(by, exit);
  // The tower lets nobody put things down, and still nobody is held there by them.
  expect(await act(reader, { kind: "drop", objectId: HELD[0] })).toMatchObject({
    code: "policy-denied",
  });
  const before = await head();
  const left = await leave(reader);
  expect(left).toMatchObject({ status: "committed", eventCount: 3 });
  expect(left).not.toHaveProperty("visitorSpaceId");
  expect(answers.at(-1)!.events.at(-1)!.payload).toMatchObject({
    kind: "left",
    spaceId: "beacon.tower",
    arrivals: [],
  });

  const through = await head();
  const seen = <T>(read: (client: PostgreSqlClient) => Promise<T>) =>
    withClient(fixture.environment, read);
  const asReader = { ...authorization, principalId: reader.principalId };
  const asAlice = { ...authorization, principalId: alice.principalId };
  const tower = decodeOpaqueId("beacon.tower", "SpaceId");
  await seen(async (client) => {
    const worlds = new PostgreSqlWorldOwnerReader(client);
    const stored = await worlds.hydrate(asAlice, { ...scope });
    const visitors = visitorsOf(stored.document.state);
    const beside = visitors.standing(tower).filter(isPlaced);
    expect(beside.map(({ personaId }) => personaId)).toEqual([alice.personaId]);
    expect(await presentVisitors(client, asReader, { ...scope, ...reader }, beside)).toEqual([
      alice.personaId,
    ]);
    // Their row stays, in no place, with the ways they went.
    expect(visitors.body(reader)).toMatchObject({ spaceId: null, crossings: [{}, {}] });
    const view = await worlds.visitorView(
      { ...asReader, callerKind: "person", authentication: testPlayerCaller.authentication },
      { ...scope, ...reader },
      stored,
    );
    expect(view).toMatchObject({ anchor: null, possessions: [], beside: [] });
  });
  const watch = (who: typeof reader, request: { after: bigint } | { presence: true }) => {
    const { tenantId, worldId, timelineId } = target;
    const audience = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...audience,
      ...who,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "leave",
      requestId: "leave",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const interest = { selection: null, conversation: false, operator: false };
    return seen((client) =>
      readScenePerceptions(
        client,
        new PostgreSqlWorldOwnerReader(client),
        context,
        {
          principalId: who.principalId,
          acknowledgedRevision: null,
          connectionVersion: 1,
          audience: { ...audience, privacyClass: "public_scene", interest },
        },
        { describe: false, cues: [], ...request },
      ),
    );
  };
  expect((await watch(alice, { after: before })).frames).toEqual([
    expect.objectContaining({ description: "A visitor drops Axe.", targetId: HELD[0] }),
    expect.objectContaining({ description: "A visitor drops Hammer.", targetId: HELD[1] }),
    expect.objectContaining({ description: "A visitor left Lantern room." }),
  ]);
  expect((await watch(alice, { presence: true })).room).toMatchObject({ spaceId: "beacon.tower" });
  expect((await watch(reader, { presence: true })).room).toBeUndefined();

  const whisper = { text: "Gone?", recipient: { kind: "persona", personaId: reader.personaId } };
  expect(await act(alice, whisper, "visitor.whisper")).toMatchObject({ code: "absent" });
  expect(await act(alice, { kind: "pickup", objectId: HELD[1] })).toMatchObject({
    inventory: [HELD[1]],
  });
  expect(await act(twin)).toMatchObject({ visitorSpaceId: "beacon.hall" });
  expect(await act(reader)).toMatchObject({ code: "world-full" });
  // The hall's twin puts down nothing of what alice holds in the tower.
  expect(await leave(twin)).toMatchObject({ status: "committed", eventCount: 1 });
  expect(await leave(alice)).toMatchObject({ status: "committed", eventCount: 2 });
  // One who left perceives nothing of the place they were in, or of the entry.
  expect((await watch(reader, { after: through })).frames).toEqual([]);
  expect(await act(reader)).toMatchObject({ visitorSpaceId: "beacon.hall" });
  return JSON.stringify(answers, (key, value: unknown) =>
    key === "recordedAt" ? undefined : typeof value === "bigint" ? `${value}n` : value,
  );
}

it("leaves the world, leaving what was held, and makes room for another player", async () => {
  for (const maximumPlayers of [0, 1.5, 1025, "2"])
    expect(() =>
      parseVisitorPolicy({
        type: "clockgrove.visitor-policy",
        schemaVersion: 1,
        entrySpaceId: "hall",
        spaces: [{ id: "hall", name: "Hall", description: "A hall.", exits: [] }],
        entities: [],
        maximumPlayers,
      }),
    ).toThrow("expected an integer from 1 to 1024");
  await withDisposableDatabase(async (rows: DatabaseFixture) => {
    await withDisposableDatabase(async (memory: DatabaseFixture) => {
      const expected = await play(rows, await visitorFixture(rows, "two-players"));
      const world = await visitorFixture(memory, "two-players");
      await withClient(memory.environment, async (client) => {
        const statements: string[] = [];
        const journal = new PostgreSqlPlaceJournal(
          {
            query: (text: string, values?: readonly unknown[]) => {
              statements.push(text);
              return client.query(text, values);
            },
          },
          { ownerGeneration: 0n },
        );
        expect(JSON.parse(await play(memory, world, journal))).toEqual(JSON.parse(expected));
        // Every act ran on the memory, none on the rows alone.
        expect(statements.filter((text) => text.includes("clockgrove.begin_command("))).toEqual([]);
      });
    });
  });
});
