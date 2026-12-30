// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: A player's notebook read page by page has each entry once: a dark place keeps the name they saw
//   it by in an earlier window, more declines at one event than a page holds are all reached with what came before
//   them, also when only a later page can replay that, and a page whose record is too long to replay says so and
//   still leads on to the rest; a character asked again how they know still names the line that made the claim,
//   past the lines looked through for its words, and every line that made it when it was split between two
import { decodeOpaqueId, type NotebookPage } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader, residentLinesBefore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { linesClaiming, sourcesSaid, spokenLines } from "../src/guest-talk.js";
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
        expect(found.length).toBeLessThan(20);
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
    await pass(39_995n - (await head()));
    await say("listen", "Listen to the keeper.");
    expect(await head()).toBe(39_996n);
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
    const all = [...before, told("Listen to the keeper."), ...declines];
    const split = await pages();
    expect(split.slice(0, 2).map(({ entries }) => entries.length)).toEqual([100, 100]);
    expect(split.toReversed().flatMap(texts)).toEqual(all);

    // The latest page can't replay the line they stand at, and the page before it can: none is lost by that.
    await pass(10n);
    const late = await pages();
    expect(late.map(({ partial }) => partial).slice(0, 2)).toEqual([true, undefined]);
    expect(late.toReversed().flatMap(texts)).toEqual(all);

    // Past what one page may replay, only what needs no replay is told, and the page says so.
    await pass(41_000n);
    await say("far", "Is anyone there?");
    const far = await pages();
    expect(far[0]).toMatchObject({ entries: [], partial: true });
    expect(far.at(-1)!.partial).toBeUndefined();
    expect(far.toReversed().flatMap(texts)).toEqual(all);
  });
}, 60_000);

it("names the line a claim was made in however often its speaker is asked how they know", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, authorization, identity } = await visitorFixture(fixture, "dark-notebook");
    const claim = "The lamp was lit at noon.";
    const actorId = "beacon.master";
    const say = async (key: string, payload: object, type = "visitor.answer") => {
      await submit(key, payload, null, identity, type);
      const event = await sql(`SELECT jsonb_build_object('eventId', event_id, 'tenantId', tenant_id,
          'worldId', world_id, 'timelineId', timeline_id, 'partitionId', partition_id,
          'partitionSequence', partition_sequence::text)
        FROM clockgrove.events WHERE event_type='VisitorSpeech'
        ORDER BY partition_sequence DESC LIMIT 1`);
      return JSON.parse(event);
    };
    /** The lines the world would name if they asked now. */
    const named = async (key: string, claim: string) => {
      const asked = await say(key, { text: "How do you know?" }, "visitor.say");
      return withClient(fixture.environment, async (client) =>
        linesClaiming(
          claim,
          await residentLinesBefore(client, authorization, asked, actorId, [claim]),
        ),
      );
    };
    await submit("join");
    expect(await named("early", claim)).toBeUndefined();
    const { eventId } = await say("claim", { actorId, text: claim });
    expect(await named("first", claim)).toEqual([eventId]);
    const words = "I've always known it";
    const source = { claim, words, way: "told", saidIn: [eventId] };
    // More answers than the lines that are looked through for the claim's own words.
    for (let time = 1; time <= 17; time++)
      await say(`answer-${time}`, { actorId, text: `${words}.`, sources: [source] });
    expect(await named("again", claim)).toEqual([eventId]);

    // One line ends inside a claim, and the next says the rest of it and its source.
    const split = "The key to the tower is under the miller's bed.";
    const lines = spokenLines(`${"Good day to you. ".repeat(28)}${split} A visitor told me.`);
    expect(lines[1]).toBe("miller's bed. A visitor told me.");
    const [, given] = sourcesSaid(lines, [
      { claim: split, words: "A visitor told me", how: { way: "told", tellerId: "wick.teller" } },
    ]);
    const start = await say("split-0", { actorId, text: lines[0] });
    const sources = given!.map(({ lines: _, ...one }) => ({ ...one, saidIn: [start.eventId] }));
    const end = await say("split-1", { actorId, text: lines[1], sources });
    // Who heard only the first of them is not given the claim by a later answer for it.
    expect(await named("whole", split)).toEqual([start.eventId, end.eventId]);
  });
}, 60_000);
