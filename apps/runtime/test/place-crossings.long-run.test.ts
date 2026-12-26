// test-tier: 2
// test-seconds: 330
// test-claim: 100 places, 100 travellers and 10,000 crossings lose and double nobody while owners
//   are killed at random, and the places' records merge into one identical list each time
// test-reason: The size issue 1969 names. A crossing commits in two places, so 10,000 of them are
//   some 30,000 transactions.

import { JournalRevisionConflictError, readingOrder } from "@clockgrove/application";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { coin, placeOwners, placesWorld, room, satchel, traveller } from "./places-fixture.js";
import {
  connect,
  type DatabaseFixture,
  provisionTestWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const PLACES = 100;
const CROSSINGS = 10_000;
/** Decision: machines the owners run on; each is one connection with its own caches, killed whole. */
const MACHINES = 8;
/** Decision: crossings between two of PostgreSQL's own ANALYZE runs, which a server does by itself. */
const ANALYZE_EVERY = 250;
/** Decision: one machine killed for about this many crossings begun. */
const KILL_EVERY = 100;
const SEED = 1969;

/** Decision: room for a few visitors with all they carry, so some places turn travellers away. */
const FULL = 15;
const limits = vi.hoisted(() => ({ things: 12_800 }));
vi.mock(import("@clockgrove/domain"), async (original) =>
  Object.defineProperty({ ...(await original()) }, "WORLD_MAX_THINGS", {
    get: () => limits.things,
    enumerable: true,
  }),
);

/** mulberry32: what the run draws is the same for a seed; who draws it is up to the machines. */
function choices(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
  };
}

/** Whoever is in more than one place, or in none and not on the way; empty at every moment. */
const ASTRAY = `
  WITH held AS (
    SELECT row_key AS id, count(*) AS places FROM clockgrove.partition_state_rows
     WHERE collection = 'thing' GROUP BY row_key),
  leaving AS (
    SELECT d.payload->'kernelEvent' AS event FROM clockgrove.events AS d
     WHERE d.event_type = 'place.departed' AND NOT EXISTS (
       SELECT 1 FROM clockgrove.events AS a
        WHERE a.causation_id = d.event_id AND a.event_type = 'place.arrived')
     AND NOT EXISTS (
       SELECT 1 FROM clockgrove.events AS r JOIN clockgrove.events AS b
         ON b.causation_id = r.event_id AND b.event_type = 'place.returned'
        WHERE r.causation_id = d.event_id AND r.event_type = 'place.refused'))
  SELECT (SELECT count(*) FROM held WHERE places <> 1) || '/' ||
    ((SELECT count(*) FROM held) + 3 * (SELECT count(*) FROM leaving))`;

it("loses and doubles nobody in 10,000 crossings with owners killed at random", async () => {
  const world = await placesWorld({ places: PLACES });
  limits.things = FULL;
  const pick = choices(SEED);
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const provisioned = await provisionTestWorld(fixture, world, "principal-crossings");
    const sql = truthOf(fixture);

    // One admin session for the places' revisions, which each act reads before it is sent.
    const admin = connect(fixture.environment, undefined, fixture.environment.PGUSER);
    let looked: Promise<unknown> = Promise.resolve();
    const look = (text: string): Promise<string> => {
      const next = looked.then(async () =>
        String(Object.values((await admin.query(text, [])).rows[0] as object)[0]),
      );
      looked = next;
      return next;
    };

    /** A machine runs one thing at a time; what was running when it is killed is lost with it. */
    const start = async () => {
      const client = connect(fixture.environment);
      const { rows } = await client.query("SELECT pg_backend_pid() AS pid", []);
      const { pid } = rows[0] as { pid: number };
      return { client, pid, owners: placeOwners(client, provisioned, look) };
    };
    type Owners = ReturnType<typeof placeOwners>;
    const machines = await Promise.all(
      Array.from({ length: MACHINES }, async () => ({
        ...(await start()),
        last: Promise.resolve(),
      })),
    );
    let lostWork = 0;
    const kill = async (machine: (typeof machines)[number]) => {
      const { client, pid, last } = machine;
      Object.assign(machine, await start());
      await sql(`SELECT pg_terminate_backend(${pid})`);
      await last;
      await client.close().catch(() => {});
    };
    /** Runs on the machine that has the place, again until it is answered, as a sender retries. */
    const run = async <T>(index: number, work: (owners: Owners) => Promise<T>): Promise<T> => {
      const machine = machines[index % MACHINES]!;
      for (;;) {
        const { client } = machine;
        const turn = machine.last.then(() => work(machine.owners));
        machine.last = turn.then(
          () => {},
          () => {},
        );
        try {
          return await turn;
        } catch (error) {
          if (client === machine.client) throw error;
          lostWork += 1;
        }
      }
    };

    /** Acts until it is recorded: again as it was sent, and anew once the place has moved on. */
    const act = async (index: number, key: string, type: string, fields: object) => {
      for (let sent = 0; ; sent += 1) {
        let made: bigint | undefined;
        try {
          const { commandId, value } = await run(index, async (owners) => {
            made ??= await owners.revisionOf(index);
            return owners.act(index, `${key}-${sent}`, type, fields, undefined, made);
          });
          expect(value).toMatchObject({ status: "committed" });
          return commandId;
        } catch (error) {
          // The place is past what this was made against and holds no receipt of it.
          if (!(error instanceof JournalRevisionConflictError)) throw error;
        }
      }
    };

    const pack = async (index: number) => {
      const put = (objectId: string, containerId: string) =>
        act(index, `put-${objectId}`, "containment.put", { objectId, containerId });
      await put(coin(index), satchel(index));
      await put(satchel(index), traveller(index));
    };
    await Promise.all(Array.from({ length: PLACES }, (_, index) => pack(index)));
    await sql("ANALYZE");

    let begun = 0;
    let arrived = 0;
    let turnedAway = 0;
    const astray = new Set<string>();
    const kills: Promise<void>[] = [];
    const travel = async (who: number) => {
      let at = who;
      for (let step = 0; arrived < CROSSINGS; step += 1) {
        const to = (at + 1 + pick(PLACES - 1)) % PLACES;
        const from = at;
        begun += 1;
        if (begun % KILL_EVERY === 0) kills.push(kill(machines[pick(MACHINES)]!));
        if (begun % ANALYZE_EVERY === 0) {
          await sql("ANALYZE");
          astray.add(await sql(ASTRAY));
        }
        const command = await act(from, `cross-${who}-${step}`, "place.depart", {
          objectId: traveller(who),
          toSpaceId: room(to),
          reason: "To see the next place.",
        });
        // The queue delivers at least once, to whichever consumer: some of it twice, or at once.
        const deliver = async (commandId: string, over: number): Promise<string[]> => {
          const answers = [];
          for (const { scope, message } of await run(over, (own) => own.messages(commandId))) {
            const place = Number(scope.spaceId.slice(-3));
            const once = () => run(place, (own) => own.answer(scope, message));
            const again = pick(10) === 0 ? 2 : 1;
            const taken = await Promise.all(Array.from({ length: again }, once));
            if (again === 2) expect(taken[1]).toEqual(taken[0]);
            answers.push(message.kind, ...(await deliver(taken[0]!.commandId, place)));
          }
          return answers;
        };
        const answers = await deliver(command, from);
        if (answers.includes("return")) turnedAway += 1;
        else {
          arrived += 1;
          at = to;
        }
      }
      return at;
    };
    const ended = await Promise.all(Array.from({ length: PLACES }, (_, who) => travel(who)));
    await Promise.all(kills);

    await withClient(fixture.environment, async (client) => {
      const own = placeOwners(client, provisioned, sql);
      const where = JSON.parse(
        await sql(`SELECT json_object_agg(row_key, regexp_replace(partition_id, '^.*:', ''))
          FROM clockgrove.partition_state_rows WHERE collection = 'thing'`),
      );
      expect([...astray, await sql(ASTRAY)].filter((seen) => seen !== `0/${3 * PLACES}`)).toEqual(
        [],
      );
      ended.forEach((at, who) => {
        for (const id of [traveller(who), satchel(who), coin(who)])
          expect(where[id]).toBe(room(at));
      });

      const records = await own.records();
      const list = readingOrder(records);
      const count = (type: string) => list.filter((event) => event.type === type).length;
      expect(count("place.departed")).toBe(arrived + turnedAway);
      expect(count("place.arrived")).toBe(arrived);
      expect(count("place.refused")).toBe(turnedAway);
      expect(count("place.returned")).toBe(turnedAway);

      const ids = list.map(({ eventId }) => eventId as string);
      const placeInList = new Map(ids.map((id, index) => [id, index]));
      expect(placeInList.size).toBe(list.length);
      const early = list.filter(
        ({ causationId, eventId }) =>
          causationId !== undefined && placeInList.get(causationId)! > placeInList.get(eventId)!,
      );
      expect(early).toEqual([]);
      const shuffled = [...(await own.records())]
        .map((record) => ({ record, key: pick(1 << 30) }))
        .sort((left, right) => left.key - right.key)
        .map(({ record }) => record);
      expect(readingOrder(shuffled).map(({ eventId }) => eventId)).toEqual(ids);
      expect((await own.replay(records)).flatMap(([mismatches]) => mismatches)).toEqual([]);
    });
    for (const { client } of [{ client: admin }, ...machines]) await client.close();
    // The run met what it is for: owners died with work in hand, and places turned travellers away.
    expect(lostWork).toBeGreaterThan(0);
    expect(turnedAway).toBeGreaterThan(0);
  });
}, 900_000);
