import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../packages/client/src/index.js";
import { recordModelOff } from "../../../tests/e2e/north-star/model-off.js";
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
  "links captured source, clock mapping and attributed weather command with SDK reconnect convergence",
  () =>
    withNativeWorldOwner(
      async (owner) => {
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
          await expect
            .poll(() => projections.map((p) => p?.revision))
            .toEqual([revision, revision]);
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
        } finally {
          first.disconnect();
          second.disconnect();
        }
      },
      { ruleExecution: "on", modelRoutes: false },
    ),
  // testing.md: three convergence polls plus ingestion (4 × 30 seconds), plus setup.
  150000,
);
