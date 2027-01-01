// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: What a visitor says to a judge of personal details, and an act on a branch already
//   written, check the caller and prepare once each before their place writes them, and a refused one leaves
//   no judge's call admitted
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { before, ONCE, type RoundTrip, wire } from "./world-owner/round-trips.js";

it.skipIf(isNativeWorldOwnerChild())(
  "owns a native runtime and disposable PostgreSQL",
  async () => {
    await runNativeWorldOwnerProcess(
      "apps/runtime/test/act-preparation-words.journey.postgres.test.ts",
      "fixture+visitors",
    );
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "judged words and a branch's act check the caller and prepare once each before their place writes them",
  async () => {
    const trips: RoundTrip[] = [];
    process.env.MODERATION_SHADOW_CONFIG = JSON.stringify({ modelAlias: "judge", model: "j/j" });
    let judged = 0;
    await withNativeWorldOwner(
      async (owner) => {
        await owner.sql(`UPDATE clockgrove.world_memberships
          SET grants = grants || ARRAY['runtime:world-observe','runtime:world-author']
          WHERE principal_id = 'principal-runtime'`);
        let acts = 0;
        const send = (type: string, fields: object, timelineId = owner.scope.timelineId) => {
          const command = advanceCommand(owner.world, `asked-once-${++acts}`, 0n, null);
          const target = { ...command.target, timelineId } as typeof command.target;
          return owner.submit(
            { ...command, target, type, payload: { schemaVersion: 1, ...fields } },
            { timelineId },
          );
        };
        const act = async (...sent: Parameters<typeof send>) => {
          const { status, body } = await send(...sent);
          expect(status, JSON.stringify(body)).toBe(200);
        };
        const say = () => act("visitor.say", { text: "Good evening." });
        const held = () => owner.sql("SELECT count(*) FROM clockgrove.usage_reservations");

        await act("visitor.join", {});
        await say();
        const [calls, spoken] = [judged, await before(trips, say, "commit_place_batch")];
        expect([judged - calls, spoken]).toEqual([1, ONCE]);

        // Refused before its judge is asked, for a card number and for a right: no call is held.
        const card = await send("visitor.say", { text: "It is 4111 1111 1111 1111." });
        expect([card.status, card.body]).toMatchObject([422, { error: "sensitive-text" }]);
        const right = (change: string) =>
          owner.sql(`UPDATE clockgrove.world_memberships
            SET grants = ${change}(grants, 'runtime:world-command')
            WHERE principal_id = 'principal-runtime'`);
        await right("array_remove");
        expect((await send("visitor.say", { text: "Hello?" })).status).toBe(403);
        await right("array_append");
        expect(judged).toBe(calls + 1);
        await expect.poll(held, { timeout: 30_000 }).toBe("0");

        // The first write on a branch makes its rows; the next finds them, and is stepped by the
        // connection that writes it.
        const { branchTimelineId } = await forkFixtureWorld(owner, "asked-once");
        const look = () => act("visitor.sense", { action: { kind: "touch" } }, branchTimelineId);
        await look();
        await look();
        expect(await before(trips, look, "clockgrove.append_command(", true)).toEqual(ONCE);

        // Archived, it is refused by the branch's own rule.
        await owner.sql("UPDATE clockgrove.timelines SET state = 'archived' WHERE kind = 'branch'");
        expect(await send("visitor.say", { text: "Hello?" }, branchTimelineId)).toEqual({
          status: 409,
          body: { error: "branch_archived" },
        });
      },
      {
        databaseDelay: { delayMs: 0, sent: wire(trips) },
        // The judge of personal details, which finds nothing.
        modelTransport: async (request) => {
          judged++;
          const { questions } = (await request.json()) as {
            questions: Record<string, { type: string; criteria?: object }>;
          };
          const answers = Object.entries(questions).map(([name, { type, criteria }]) => [
            name,
            type === "boolean"
              ? { type, probability: 0 }
              : { type, choice: Object.keys(criteria ?? {})[0] },
          ]);
          return Response.json({ answers: Object.fromEntries(answers) });
        },
      },
    );
  },
  120_000,
);
