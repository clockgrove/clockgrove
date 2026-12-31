// test-tier: 1
// test-seconds: 140
// test-claim: The same acts in the shared Wickerfold and in a private one get the same answers and refusals, and leave the same events and state, apart from identity.
// test-reason: Sameness must hold from the guest's tool to the database, through routes, authority, rules and storage.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope } from "./guest-shared-world.js";
import { packWith } from "./private-world-undo-fixture.js";
import { HAWTHORN, HOUR, STILE, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

type Args = Record<string, unknown>;
const commons = (kind: string, args: Args = {}) => ["shared_commons", { kind, ...args }] as const;
const offer = (to: string, giveQuantity: number) =>
  commons("trade-offer", { to, give: "food", giveQuantity, want: "water", wantQuantity: 1 });
/** What A (0) and B (1) do, in order; a number alone moves the clock on to that hour. */
const ACTS: readonly (number | readonly [0 | 1, string, Args] | readonly [0 | 1, string])[] = [
  [0, "shared_look"],
  [0, "shared_say", { text: "Is this bed free?" }],
  [1, "shared_whisper", { personId: "A", text: "Take it." }],
  [1, "shared_emote", { text: "points at the Stile bed" }],
  [0, "shared_go", { exit: "north" }],
  [0, "shared_attempt", { text: "Whistle for rain." }],
  [0, "shared_play", { target: "wick.well" }],
  [0, ...commons("plot-claim", { plotId: STILE })],
  [1, ...commons("plot-claim", { plotId: STILE })],
  [1, ...commons("plot-claim", { plotId: HAWTHORN })],
  [0, ...commons("plot-water", { plotId: "wick.plot-bettany", quantity: 1 })],
  [0, ...commons("plot-water", { plotId: STILE, quantity: 4 })],
  [1, ...commons("plot-water", { plotId: STILE, quantity: 1 })],
  [0, ...commons("plot-allow", { plotId: STILE, personaId: "B", uses: ["water", "harvest"] })],
  [0, ...commons("build", { exit: "north", returnExit: "south", name: "Shed" })],
  6,
  [1, ...commons("plot-water", { plotId: STILE, quantity: 4 })],
  13,
  [1, ...commons("plot-harvest", { plotId: STILE, quantity: 3 })],
  [0, ...commons("plot-fill", { plotId: STILE, sourceObjectId: "wick.well" })],
  [0, ...offer("B", 9)],
  [0, ...offer("wick.no-one", 1)],
  [0, ...offer("B", 1)],
  [1, ...commons("trade-accept", { tradeId: "OFFER" })],
  [0, ...offer("B", 1)],
  [0, ...commons("trade-withdraw", { tradeId: "OFFER" })],
  [1, ...commons("plot-plant", { plotId: STILE })],
  [0, ...commons("plot-clear", { plotId: STILE })],
  [0, ...commons("plot-plant", { plotId: STILE })],
  [0, "shared_plot"],
  [1, "shared_wait"],
  [1, "shared_leave"],
  [1, "shared_say", { text: "Goodbye." }],
  [0, "shared_look"],
  30,
  [0, "shared_plot"],
];

it("gives the same acts the same outcome in a shared and a private Wickerfold", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "private-wickerfold-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // The private world draws from the same streams as the shared one, not from its own.
  const pack = await packWith(wickerfold, directory, {
    visitors: (policy) => {
      policy.fixedPrivateSeed = true;
    },
  });
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "games"), undefined, {
      "Whistle for rain.": { kind: "none" },
    });
    await serve("provision", async (world, call) => {
      /** `text` with every minted ID, and the name a visitor's ID gives them, by first appearance. */
      const unnamed = (text: string) => {
        const names = new Map<string, string>();
        return text.replace(MINTED, (id) => {
          if (!names.has(id)) names.set(id, `#${names.size}`);
          return names.get(id)!;
        });
      };
      const play = async (tokens: readonly [string, string]) => {
        const scope = (await guestScope(world.origin, tokens[0])) as typeof world.scope;
        const people = await Promise.all(
          tokens.map(async (token) => (await call("shared_join", { token })).value.personaId),
        );
        const answers: string[] = [];
        for (const act of ACTS) {
          if (typeof act === "number") {
            // The growers' busy day takes more than one call to pass.
            for (let complete = false; !complete; ) {
              const moved = await fetch(world.clock.advance, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${world.owner.credential}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ ...scope, throughMs: act * HOUR }),
              });
              const answer = (await moved.json()) as { complete?: boolean; error?: string };
              // A call that outlasts its request may be repeated: the time it moves to is absolute.
              if (moved.status !== 503)
                expect(answer).toEqual(expect.objectContaining({ commands: expect.any(Number) }));
              complete = answer.complete === true;
            }
            continue;
          }
          const [who, tool, args = {}] = act;
          const plot = JSON.stringify(args).includes("OFFER")
            ? (await call("shared_plot", { token: tokens[0] })).value
            : undefined;
          const named = JSON.stringify(args)
            .replace('"A"', JSON.stringify(people[0]))
            .replace('"B"', JSON.stringify(people[1]))
            .replace("OFFER", plot?.offers[0]?.id);
          const answer = await call(tool, { token: tokens[who], ...JSON.parse(named) });
          // Only a private world has a leader.
          for (const look of [answer.value, answer.value.look]) delete look?.leader;
          answers.push(`${tool} ${JSON.stringify(args)} ${JSON.stringify(answer)}`);
        }
        const kept = await truthOf(fixture)(
          `SELECT (SELECT string_agg(jsonb_build_array(e.event_type, e.simulation_time, e.payload)::text, E'\\n'
                     ORDER BY e.partition_sequence)
                     FROM clockgrove.events e WHERE e.world_id = '${scope.worldId}')
                  || E'\\n' || s.document
             FROM clockgrove.partition_states s WHERE s.world_id = '${scope.worldId}'`,
        );
        const [, caseId] = /"caseId": "([^"]+)"/u.exec(kept)!;
        return {
          answers: answers.map(unnamed),
          kept: unnamed(kept.replaceAll(caseId!, "the case")).split("\n"),
        };
      };
      const guest = async () => (await call("shared_join")).value.token as string;
      const [a, b] = [await guest(), await guest()];
      const mine = (await call("start_world", {})).value;
      const friend = (await call("enter_world", { invitation: mine.invitation })).value;
      // Two worlds that share nothing, so their days pass side by side.
      const [shared, apart] = await Promise.all([play([a, b]), play([mine.token, friend.token])]);
      expect(apart.answers).toEqual(shared.answers);
      expect(apart.kept).toEqual(shared.kept);
      // Not alike because nothing happened: most of the acts were done.
      expect(shared.answers.filter((line) => line.includes('"committed"'))).toHaveLength(17);
      // Words that fit no act are refused, in either world.
      expect(shared.answers.find((line) => line.startsWith("shared_attempt"))).toContain(
        '"no-effect"',
      );
    });
  });
}, 900_000);

/** Digests, minted IDs, and the name a guest's ID gives them. */
const MINTED =
  /membership-(?:guest-)?[0-9a-f]{16}|[a-z]+(?:id)?[_-][0-9a-f]{16,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64,}|Guest [0-9a-f]{6}/gu;
