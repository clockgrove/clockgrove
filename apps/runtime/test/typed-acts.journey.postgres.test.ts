// test-tier: 1
// test-seconds: 65
// test-claim: Typed acts report speech, arrival, listening and pickup, adding only model statements and any standalone ask save to a chosen act or look.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { gold, startWorld } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each(["one", "many", "turns", "dark"])("counts all SQL for typed acts in %s", async (mode) => {
  const work = await mkdtemp(join(tmpdir(), "typed-"));
  try {
    const worker = bundleLocalWorker(work);
    const trips: RoundTrip[] = [];
    let during: (() => Promise<void>) | undefined;
    const intervening = Promise.withResolvers<void>();
    const write = "clockgrove.commit_place_batch(";
    let resume: (() => void) | undefined;
    const go = "Walk through the north door.";
    const pick = "Bring the hammer along.";
    const listen = "What can I hear?";
    const say = "Good evening everyone!";
    const examine = "What is that desk made of?";
    await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
      const fixture: LocalDatabaseFixture = {
        ...source,
        withLoopbackTransport(operation, options) {
          return source.withLoopbackTransport(async (port) => {
            const proxy = await distantDatabase(port, {
              delayMs: 0,
              sent: wire(trips, () => {
                if (resume && trips.at(-1)?.statement.includes(write)) {
                  resume();
                  resume = undefined;
                }
              }),
              beforeReply(send) {
                if (during && trips.at(-1)?.statement.includes("finish_referee_call")) {
                  const speak = during;
                  during = undefined;
                  resume = send;
                  intervening.resolve(speak().finally(() => resume?.()));
                } else send();
              },
            });
            try {
              return await operation(proxy.port);
            } finally {
              await proxy.close();
            }
          }, options);
        },
      };
      const { call, close } = await startWorld(work, worker, true, undefined, {
        // Keep independent reaction workers off the wire measured for each request.
        database: { fixture, mode: "provision", manualReactions: true },
        time: "play",
        refereeScript: {
          [go]: act("move", { exit: "north" }),
          [pick]: act("pickup", { objectId: "beacon.hammer" }),
          [listen]: act("listen"),
          [say]: act("say"),
          [examine]: act("examine", {}, { first: "5" }),
        },
        ...(mode === "many" && {
          behavior: {
            places: [
              {
                placeId: "beacon.below",
                spaces: ["beacon.gallery", "beacon.hall", "beacon.store"],
              },
              { placeId: "beacon.above", spaces: ["beacon.tower"] },
            ],
          },
        }),
        steadyWeather: true,
        policy: ({ spaces }) => ({
          ...(mode === "dark" && { spaces: spaces.map((room) => ({ ...room, dark: true })) }),
          carrying: true,
          standingSounds: [
            {
              id: "wind",
              spaceId: "beacon.hall",
              radius: 0,
              description: "The shutters rattle",
              stopped: "The shutters stop.",
              returned: "The shutters rattle again.",
            },
          ],
          actLengths: { move: 0, care: 0 },
          playerNeeds: {},
          ...(mode === "turns" && {
            games: [
              {
                id: "table",
                name: "Table",
                about: "Reach the tower.",
                start: { on: "world" },
                players: { min: 1, max: 2 },
                turns: {
                  acts: ["move"],
                  pieces: ["beacon.hammer"],
                  leaveOnExit: false,
                  phases: [{ id: "walk", rule: "ordered", end: { count: 10 } }],
                },
                endings: [
                  {
                    id: "tower",
                    name: "Top",
                    how: "Climb.",
                    says: "Done.",
                    when: { is: "player-in", space: "beacon.tower" },
                    result: "win",
                    others: "neither",
                  },
                ],
              },
            ],
          }),
        }),
      });
      try {
        const { token } = (await call("play_join")).value;
        if (mode === "turns")
          expect((await call("play_games", { token })).value.playing[0].turn).toMatchObject({
            id: "walk",
            rule: "ordered",
          });
        const measure = async (args?: object, outcome: object = { status: "committed" }) => {
          trips.length = 0;
          const { value } = await call(args ? "play_act" : "play_look", { token, ...args });
          if (args) expect(value.outcome, JSON.stringify(args)).toMatchObject(outcome);
          else expect(value.look.place.id).toBe("beacon.hall");
          return trips.map(({ statement }) => statement.trim());
        };
        const model = [
          "SELECT * FROM clockgrove.claim_referee_usage($1,$2,$3,$4,$5,$6,$7)",
          "SELECT clockgrove.finish_referee_call($1,$2,$3,$4,$5), mode, reason FROM clockgrove.world_mode($6,$7,$8,$9)",
        ];
        if (mode === "dark") {
          const ada = (await call("play_join", { name: "Ada" })).value;
          const speak = async () => {
            const { value } = await call("play_act", {
              token: ada.token,
              action: { kind: "say", text: "Over here." },
            });
            expect(value.outcome.status).toBe("committed");
          };
          await speak();
          await measure();
          const action = { kind: "say", text: say };
          await measure({ action });
          await speak();
          const named = await measure({ action });
          await speak();
          const typed = () =>
            measure({ words: say }, { status: "committed", ruling: { act: { kind: "say" } } });
          compare("changed before asking", await typed(), [...named, ...model]);
          // Hold the settlement reply until Ada sends her write. Her post-act
          // look can overlap ours, so inspect the recheck between the writes.
          during = speak;
          await Promise.all([typed(), intervening.promise]);
          expect(resume).toBeUndefined();
          const writes = trips.flatMap(({ statement }, i) =>
            statement.includes(write) ? [i] : [],
          );
          expect(writes).toHaveLength(2);
          const between = trips.slice(writes[0]! + 1, writes[1]).map(({ statement }) => statement);
          expect(
            between.filter((sql) =>
              /SELECT event_id, partition_sequence::text AS sequence|SELECT event_bytes AS bytes FROM clockgrove.events/u.test(
                sql,
              ),
            ),
          ).toEqual([]);
          return;
        }
        // Load membership and placement before both sides, including after cross-place arrival.
        await measure({ action: { kind: "say", text: "Hello." } });
        const look = await measure();
        const none = await measure({ words: gold }, { status: "refused", code: "no-effect" });
        compare(gold, none, [...look, ...model, "SELECT clockgrove.save_ask($1::jsonb)"]);
        const chosen = async (action: object, text?: string) =>
          measure({ action }, { status: "committed", ...(text && { text }) });
        const typed = async (words: string, act: object, text?: string) =>
          measure({ words }, { status: "committed", ruling: { act }, ...(text && { text }) });
        const said = "You said: Good evening everyone!";
        const spoken = await chosen({ kind: "say", text: say }, said);
        compare(say, await typed(say, { kind: "say" }, said), [...spoken, ...model]);
        const desk = { kind: "examine", target: "beacon.desk" };
        const examined = await chosen(desk);
        compare(examine, await typed(examine, desk), [...examined, ...model, ...model]);
        const arrived = "You arrive in Chart gallery.";
        const moved = await chosen({ kind: "go", exit: "north" }, arrived);
        await chosen({ kind: "go", exit: "south" });
        compare(go, await typed(go, { kind: "move", exit: "north" }, arrived), [
          ...moved,
          ...model,
        ]);
        if (mode === "one") {
          await chosen({ kind: "go", exit: "south" });
          const heard = "You listen. The shutters rattle.";
          await chosen({ kind: "listen" }, heard);
          await typed(listen, { kind: "listen" }, heard);
          await typed(pick, { kind: "pickup", objectId: "beacon.hammer" }, "You pick up Hammer.");
          const { personaId } = (await call("play_join", { name: "Ada" })).value;
          const words = "look at Ada";
          expect((await call("play_look", { token })).value.look.care).toContainEqual({
            says: words,
            act: { kind: "observe", personaId },
          });
          const observed = await chosen({ kind: "observe", personaId });
          compare(words, await measure({ words }), observed);
        }
      } finally {
        await close();
      }
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

// Connections can interleave. Count every occurrence, including transaction control.
function compare(words: string, actual: string[], expected: string[]) {
  const delta = new Map<string, number>();
  for (const sql of actual) delta.set(sql, (delta.get(sql) ?? 0) + 1);
  for (const sql of expected) delta.set(sql, (delta.get(sql) ?? 0) - 1);
  expect
    .soft(
      [...delta]
        .filter(([, count]) => count !== 0)
        .map(([sql, count]) => [count, sql.replaceAll(/\s+/gu, " ").slice(0, 130)]),
      `${words} sent ${actual.length}, expected ${expected.length}`,
    )
    .toEqual([]);
}
