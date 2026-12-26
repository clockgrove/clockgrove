// test-tier: 0
// test-seconds: 10
// test-claim: A player's notebook read page by page has each entry once: a dark place keeps the name they saw
//   it by in an earlier window, more declines at one event than a page holds are all reached with what came before
//   them, and a page whose record is too long to replay says so and still leads on to the rest

import { decodeOpaqueId, type NotebookPage } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { notebookPlace, readNotebook } from "../src/notebook.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("reads every entry once across windows, declines and a record too long to replay", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "dark-notebook");
    const { submit, sql, identity, target, route, authorization } = world;
    const { tenantId, worldId, timelineId } = target;
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${tenantId}','alice');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "notebook",
      requestId: "notebook",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const read = (earlier?: string) =>
      withClient(fixture.environment, async (client) => {
        const before = earlier === undefined ? undefined : notebookPlace(earlier)!;
        const reader = new PostgreSqlWorldOwnerReader(client);
        const query = { ...(before && { before }) };
        return (await readNotebook(
          client,
          reader,
          undefined,
          scope,
          context,
          query,
        )) as NotebookPage;
      });
    const texts = ({ entries }: NotebookPage) => entries.map(({ text }) => text);
    /** Every page from the latest, each with what it says of itself. */
    const pages = async () => {
      const found = [await read()];
      for (let { earlier } = found[0]!; earlier; { earlier } = found.at(-1)!) {
        expect(found.length).toBeLessThan(10);
        found.push(await read(earlier));
      }
      return found;
    };
    const head = async () =>
      BigInt(
        await sql(`SELECT head_sequence FROM clockgrove.timeline_partitions
          WHERE world_id='${worldId}' AND space_id='${route.spaceId}'`),
      );
    /** Moves the partition on without committing that many acts. */
    const pass = async (events: bigint) => {
      const to = (await head()) + events;
      await sql(`UPDATE clockgrove.timeline_partitions SET head_sequence=${to};
        UPDATE clockgrove.partition_states SET covered_head_sequence=${to}`);
    };
    const say = (key: string, text: string) => submit(key, { text }, null, alice, "visitor.say");
    const sense = (key: string, kind: string) =>
      submit(key, { action: { kind, target: "beacon.hammer" } }, null, identity, "visitor.sense");
    const told = (text: string) => `Told by A visitor: “${text}”`;

    await submit("alice-join", undefined, null, alice);
    await submit("join");
    await sense("kindle", "light");
    await say("lit", "We can see.");
    await sense("quench", "extinguish");
    await pass(4_100n);
    await say("dark", "And now we can't.");
    // The window has no sight of the place; the visit before it does.
    const latest = await read();
    expect(latest.entries).toMatchObject([
      { text: told("And now we can't."), about: [{}, { kind: "place", name: "Lighthouse hall" }] },
    ]);
    const before = [...texts(await read(latest.earlier)), ...texts(latest)];
    expect(before).toContain(told("We can see."));

    // More declines than two pages hold, with no event between them.
    await sql(`WITH allowed AS (INSERT INTO clockgrove.authority_decisions
      SELECT (jsonb_populate_record(d, jsonb_build_object('command_id', 'no-' || n,
        'authority_decision_id', 'authority:no-' || n))).*
        FROM clockgrove.authority_decisions d, generate_series(1, 230) n WHERE d.command_id='join')
      INSERT INTO clockgrove.command_receipts
      SELECT (jsonb_populate_record(r, jsonb_build_object('command_id', 'no-' || n, 'status', 'rejected',
        'authority_decision_id', 'authority:no-' || n,
        'canonical_event_ids', '[]'::jsonb, 'committed_at', now() + n * interval '1 ms', 'result',
        jsonb_build_object('projectionDelta', jsonb_build_object('answered', jsonb_build_object(
          'characterId', 'beacon.master', 'reason', 'No ' || n || '.', 'spaceId', '${route.spaceId}',
          'after', '${await head()}', 'simulationTime', '0')))))).*
        FROM clockgrove.command_receipts r, generate_series(1, 230) n WHERE r.command_id='join'`);
    const declines = Array.from({ length: 230 }, (_, n) => `Told by Keeper: “No ${n + 1}.”`);
    const all = [...before, ...declines];
    const split = await pages();
    expect(split.slice(0, 2).map(({ entries }) => entries.length)).toEqual([100, 100]);
    expect(split.toReversed().flatMap(texts)).toEqual(all);

    // Past what one page may replay, only what needs no replay is told, and the page says so.
    await pass(41_000n);
    await say("far", "Is anyone there?");
    const far = await pages();
    expect(far[0]).toMatchObject({ entries: [], partial: true });
    expect(far.at(-1)!.partial).toBeUndefined();
    expect(far.toReversed().flatMap(texts)).toEqual(all);
  });
}, 60_000);
