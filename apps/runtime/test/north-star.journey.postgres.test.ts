import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../packages/client/src/index.js";
import { durableNorthStarFaults } from "../../../tests/e2e/north-star/durable-faults.js";
import { recordModelOff } from "../../../tests/e2e/north-star/model-off.js";
import { recordFaultResults } from "../../../tests/e2e/north-star/record.js";
import { truthOf } from "./world-fixture.js";
import {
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
        // Match the native owner SQL waiter's 10ms cadence without adding fixed settling sleeps.
        const waitFor = async (probe: () => Promise<boolean>) => {
          const until = Math.min(deadline, Date.now() + 30000);
          while (Date.now() < until) {
            if (await probe()) return;
            const remaining = until - Date.now();
            if (remaining > 0)
              await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
          }
          throw new Error("north-star shared recovery deadline expired");
        };
        const scope = decodeBrowserScope(owner.scope);
        const projections: (SceneProjection | undefined)[] = [];
        const statuses: string[][] = [[], []];
        const make = (index: number) =>
          new SceneProjectionClient(
            scope,
            async (signal) =>
              sceneSocket(scope, () => owner.token(), await owner.origin(), { signal }),
            (status, _scene, projection) => {
              statuses[index]!.push(status);
              if (status === "ready") projections[index] = projection;
            },
          );
        const first = make(0);
        let second = make(1);
        const head = () => owner.sql("SELECT revision::text FROM clockgrove.partition_states");
        const converge = async () => {
          const revision = BigInt(await head());
          await waitFor(
            async () =>
              statuses.every((history) => history.at(-1) === "ready") &&
              projections[0]?.revision === revision &&
              projections[1]?.revision === revision,
          );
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
          const injection = {
            file: relative(
              fileURLToPath(new URL("../../../", import.meta.url)),
              expect.getState().testPath ?? "",
            )
              .split(sep)
              .join("/"),
            test: expect.getState().currentTestName,
          };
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
