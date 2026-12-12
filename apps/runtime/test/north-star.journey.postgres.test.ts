import { expect, it } from "vitest";
import { durableNorthStarFaults } from "../../../tests/e2e/north-star/durable-faults.js";
import { recordModelOff } from "../../../tests/e2e/north-star/model-off.js";
import {
  northStarObservers,
  waitForNorthStar,
} from "../../../tests/e2e/north-star/owner-recovery.js";
import { recordFaultResults } from "../../../tests/e2e/north-star/record.js";
import { truthOf } from "./world-fixture.js";
import {
  currentNativeTestIdentity,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { northStarRainDecision } from "./world-owner/north-star.js";

const file = "apps/runtime/test/north-star.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "captures north-star rain through the native ingestion workflow",
  () =>
    runNativeWorldOwnerProcess(file, "fixture/reference+north-star", {
      queues: true,
      timeoutMs: 150000,
      prepare: async (fixture) => {
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-ingest','runtime:world-operate','runtime:world-command','runtime:world-inspect','runtime:world-observe','runtime:world-author'])),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}' WHERE principal_id='principal-runtime'`,
        );
      },
    }),
  // testing.md: allow the 150-second child deadline plus parent setup.
  180000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "recovers durable north-star faults with ready SDK clients, committed retry state and acknowledged duplicates",
  () =>
    withNativeWorldOwner(
      async (owner) => {
        // Keep the original four 30-second poll windows as one shared budget; reserve
        // the remaining 30 seconds of the existing child deadline for setup/cleanup.
        const deadline = Date.now() + 120000;
        const waitFor = (probe: () => Promise<boolean>) => waitForNorthStar(probe, deadline);
        const observers = northStarObservers(owner);
        const { make, ready, projections, histories: statuses } = observers;
        const first = observers.clients[0]!;
        let second = observers.clients[1]!;
        const converge = async () => {
          await ready(deadline);
          expect(statuses.map((history) => history.at(-1))).toEqual(["ready", "ready"]);
          expect(projections[1]).toEqual(projections[0]);
        };
        try {
          await Promise.all([first.connect(), second.connect()]);
          await converge();
          // Discard the entire reducer and cursor, as after client context loss.
          second.disconnect();
          projections[1] = undefined;
          const consequence = await northStarRainDecision(owner);
          second = make(1);
          await second.connect();
          await converge();
          expect(statuses[1]!.filter((s) => s === "connecting")).toHaveLength(4);
          expect(statuses.map((s) => s.at(-1))).toEqual(["ready", "ready"]);
          await recordModelOff(owner, consequence);
          await converge();
          const completed = await durableNorthStarFaults(
            owner,
            consequence.decisionCommandId,
            converge,
            waitFor,
          );
          const recorded = await recordFaultResults(
            "model-off",
            owner.scope,
            {
              file,
              test: "recovers durable north-star faults with ready SDK clients, committed retry state and acknowledged duplicates",
            },
            ["browser context loss", ...completed],
          );
          expect(recorded.scope).toEqual(owner.scope);
          const injection = currentNativeTestIdentity();
          expect(recorded.failurePoints).toEqual([
            { id: "browser context loss", status: "new", injection },
            { id: "PostgreSQL/Hyperdrive interruption", status: "new", injection },
            { id: "socket delivery-ledger loss", status: "new", injection },
            { id: "Queue duplicate/DLQ", status: "new", injection },
            { id: "Worker/DO deploy", status: "hosted-pending" },
          ]);
          expect(recorded.clientScope).toEqual(["asset failure"]);
        } finally {
          first.disconnect();
          second.disconnect();
        }
      },
      { ruleExecution: "on", modelRoutes: false },
    ),
  // testing.md: all recovery polls share the original 120-second budget, plus setup.
  150000,
);
