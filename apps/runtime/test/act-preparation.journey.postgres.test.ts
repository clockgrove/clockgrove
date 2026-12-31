// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: A repeated act from a signed-in caller opens one database connection and makes one
//   round trip on it before its place writes it, a refund with its grant too, and is refused
//   without the function that asks
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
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
      "apps/runtime/test/act-preparation.journey.postgres.test.ts",
      "fixture/reference",
    );
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "a repeated act asks PostgreSQL once before its place writes it",
  async () => {
    const trips: RoundTrip[] = [];
    await withNativeWorldOwner(
      async (owner) => {
        let acts = 0;
        const send = () =>
          owner.submit({
            ...advanceCommand(owner.world, `asked-once-${++acts}`, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: acts * 100 },
          });
        const act = async () => {
          const { status, body } = await send();
          expect(status, JSON.stringify(body)).toBe(200);
        };
        // What the act before it left to perceive is written first, so it is not counted here.
        const passes = `/scene/perception-passes?${new URLSearchParams(owner.scope)}`;
        const asked = async (act: () => Promise<void>) => {
          expect((await owner.request(passes, null)).status).toBe(200);
          return before(trips, act, "commit_place_batch");
        };

        // The first act signs the caller in and loads the place; the next ones repeat it.
        await act();
        const repeated = await asked(act);
        // Written past the run's console filter: the counts are the change's evidence.
        process.stdout.write(`act-preparation ${JSON.stringify(repeated, null, 1)}\n`);
        expect(repeated).toEqual(ONCE);

        // A refund asks for its purchase's grant in the same call.
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-purchase')
            WHERE principal_id = 'principal-runtime'`,
        );
        const purchase = async (action: "grant" | "refund") => {
          const { status, body } = await owner.request("/v1/runtime/purchases", {
            version: 1,
            ...owner.scope,
            action,
            purchaseId: "asked-once",
            principalId: "principal-runtime",
            objectId: "fixture.household-food",
            resourceKind: "food",
            quantity: 2,
          });
          expect(status, JSON.stringify(body)).toBe(200);
        };
        await purchase("grant");
        expect(await asked(() => purchase("refund"))).toEqual(ONCE);

        // An upgraded database without the function has failed: the act is refused, and nothing written.
        const receipts = () => owner.sql("SELECT count(*) FROM clockgrove.command_receipts");
        const written = await receipts();
        const rename = (from: string, to: string) =>
          owner.sql(`ALTER FUNCTION clockgrove.${from} RENAME TO ${to}`);
        await rename("prepare_world_act", "gone");
        expect(await send()).toEqual({ status: 500, body: { error: "world_command_failed" } });
        expect(await receipts()).toBe(written);
        await rename("gone", "prepare_world_act");
        expect(await asked(act)).toEqual(ONCE);
      },
      { databaseDelay: { delayMs: 0, sent: wire(trips) } },
    );
  },
  120_000,
);
