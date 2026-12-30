// test-tier: 1
// test-seconds: 245
// test-claim: In a private Wickerfold whose time moves with play, one guest waters, trades and sleeps until morning for three days, and each night leaves the very events and state of a town that lived through it with the same acts.
// test-reason: The night must pass from the guest's tool to the database, through the owner's steps, the rules, a resident's own act and storage.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope } from "./guest-shared-world.js";
import { growersModel, STILE, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const commons = (args: object) => ["shared_commons", args] as const;
const water = (quantity: number) => commons({ kind: "plot-water", plotId: STILE, quantity });
const offer = { give: "water", giveQuantity: 1, want: "water", wantQuantity: 1 };
/** Bettany's own turn answers the offer: her act takes no time. */
const trade = [
  commons({ kind: "trade-offer", to: "wick.bettany", ...offer }),
  ["shared_talk", { personId: "wick.bettany", text: "Will you take my offer?" }],
] as const;
const morning = ["shared_sleep", { until: "morning" }] as const;

/**
 * Both worlds act, and live through each night, side by side, each on a server of its own: one
 * server runs its worlds' work in turn. Each night's end, and the acts before it with the world
 * time each one happens at: a minute after a claim or an offer, three after watering.
 */
const NIGHTS = [
  {
    acts: [
      [100_000, commons({ kind: "plot-claim", plotId: STILE })],
      [160_000, water(4)],
      [340_000, trade[0]],
      [400_000, trade[1]],
      [400_000, morning],
    ],
    until: 21_600_000,
  },
  {
    acts: [
      [21_600_000, water(2)],
      [21_780_000, trade[0]],
      [21_840_000, trade[1]],
      [21_840_000, morning],
    ],
    until: 108_000_000,
  },
  {
    acts: [
      [108_000_000, water(1)],
      [108_180_000, trade[0]],
      [108_240_000, trade[1]],
      [108_240_000, morning],
    ],
    until: 194_400_000,
  },
] as const;

function answer(_asked: string, prompt: string) {
  const [tradeId] = /visitor-offer-\d+(?= to you)/u.exec(prompt) ?? [];
  const input = {
    actorId: "wick.bettany",
    type: "trade.accept",
    tradeId,
    receiveObjectId: "wick.can-bettany",
  };
  return {
    reply: "A fair trade.",
    command: { capability: "world.command", input: JSON.stringify(input) },
  };
}

it("passes each night as a town passes it", { timeout: 300_000 }, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-play-clock-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const model = await growersModel(answer, onTestFinished);
  const bundle = bundleLocalWorker(directory);
  type Served = Parameters<Parameters<ReturnType<typeof serving>>[1]>;
  /** Plays every night in a world on its own server, and gives what each night left. */
  const nightsOf = (
    name: string,
    enter: (...on: Served) => Promise<{
      token: string;
      pass?: (throughMs: number) => Promise<void>;
    }>,
  ) =>
    database.withDisposableDatabase((fixture: LocalDatabaseFixture) => {
      const games = path.join(directory, name);
      const serve = serving(fixture, bundle, wickerfold, games, model.origin);
      return serve("provision", async (world, call) => {
        const { token, pass } = await enter(world, call);
        const scope = (await guestScope(world.origin, token)) as typeof world.scope;
        /**
         * The world's record and state, its rows and pending schedules with it, with every minted ID
         * named by its first appearance.
         */
        const kept = async () => {
          const rows = await truthOf(fixture)(
            `SELECT (SELECT string_agg(e.event_id || E'\\t' || jsonb_build_array(e.event_type, e.simulation_time, e.payload)::text, E'\\n'
                       ORDER BY e.partition_sequence)
                       FROM clockgrove.events e WHERE e.world_id = '${scope.worldId}'
                        AND e.event_type <> 'ClockPolicyChanged')
                    || E'\\n' || s.document || E'\\n' || s.simulation_time || E'\\n'
                    || (SELECT string_agg(jsonb_build_array(r.collection, r.row_key, r.value)::text, E'\\n')
                          FROM clockgrove.partition_state_rows r WHERE r.partition_id = s.partition_id)
                    || E'\\n' || (SELECT string_agg(p.item::text, E'\\n')
                          FROM clockgrove.partition_schedules p
                         WHERE p.partition_id = s.partition_id AND p.status = 'pending')
               FROM clockgrove.partition_states s WHERE s.world_id = '${scope.worldId}'`,
          );
          const events = new Map(
            rows.split("\n").map((row, at) => [row.split("\t", 1)[0], `event ${at}`]),
          );
          const [, caseId] = /"caseId": "([^"]+)"/u.exec(rows)!;
          const names = new Map<string, string>();
          const lines = rows
            .replaceAll(caseId!, "the case")
            // How long a model took to answer is the test machine's time, not the world's.
            .replace(/"latencyMs": \d+/gu, "")
            // A private world draws its own weather and chance.
            .replace(/"randomState", \["string", "(?:[^"\\]|\\.)*"\]/gu, "")
            .split("\n")
            .map((line) =>
              line
                .replace(/^[^\t]*\t/u, "")
                // A wait takes a busy hour in more steps, since each may end it; what happens is the same.
                .replace(/trusted:advance:[^"]+/gu, (id) => events.get(id) ?? "a step"),
            );
          // The events in their order, then the state's rows in one that no minted ID decides.
          const happened = rows.split("\n").filter((row) => row.includes("\t")).length;
          const unnamed = (line: string) => line.replace(MINTED, "");
          const state = lines
            .slice(happened)
            .sort((one, other) => unnamed(one).localeCompare(unnamed(other)));
          return [...lines.slice(0, happened), ...state].map((line) =>
            line.replace(MINTED, (id) => {
              if (!names.has(id)) names.set(id, `#${names.size}`);
              return names.get(id)!;
            }),
          );
        };
        const act = async ([tool, args]: readonly [string, object]) => {
          let { error, value } = await call(tool, { token, ...args });
          // A long night outlasts one answer, which says how to ask for the rest.
          while (value.outcome?.code === "world_catching_up")
            ({ error, value } = await call("shared_retry", { token, retry: value.outcome.retry }));
          expect(value.outcome, JSON.stringify([tool, args, value])).toMatchObject({
            status: "committed",
          });
          expect(error).toBe(false);
          return value.outcome;
        };
        const left: string[][] = [];
        for (const night of NIGHTS) {
          for (const [at, done] of night.acts) {
            if (pass) await pass(done === morning ? night.until : at);
            if (pass && done === morning) continue;
            const outcome = await act(done);
            if (done !== morning) continue;
            expect(outcome.simulationTime).toBe(String(night.until));
            expect(outcome).not.toHaveProperty("roused");
          }
          left.push(await kept());
        }
        return left;
      });
    }) as Promise<string[][]>;
  const [town, own] = await Promise.all([
    nightsOf("town", async (world, call) => {
      const townAt = async (throughMs: number) => {
        // A night holds more work than one advance does.
        let moved: { complete?: boolean; error?: string };
        do {
          const answered = await fetch(world.clock.advance, {
            method: "POST",
            headers: {
              authorization: `Bearer ${world.owner.credential}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...world.scope, throughMs }),
          });
          moved = (await answered.json()) as typeof moved;
          // On a slow machine an advance outlasts its answer and goes on: asked again, it ends there too.
          if (moved.error !== "owner_mailbox_timeout")
            expect(answered.status, JSON.stringify(moved)).toBe(200);
        } while (!moved.complete);
      };
      // What is due in the world's first moment comes before anyone, in the town as in a world born to one.
      await townAt(100_000);
      return { token: (await call("shared_join")).value.token, pass: townAt };
    }),
    nightsOf("own", async (_world, call) => ({
      token: (await call("start_world", { time: "play", entry: "one" })).value.token,
    })),
  ]);
  for (const [night, left] of town.entries()) expect(own[night]).toEqual(left);
  expect(own).toHaveLength(NIGHTS.length);
  // Bettany took each of the three offers in both worlds.
  expect(model.turns).toBe(6);
});

/** Digests, minted IDs, and the name a guest's ID gives them. */
const MINTED =
  /membership-(?:guest-)?[0-9a-f]{16}|[a-z]+(?:id)?[_-][0-9a-f]{16,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64}|Guest [0-9a-f]{6}/gu;
