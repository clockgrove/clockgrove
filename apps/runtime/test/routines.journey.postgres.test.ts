// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 0
// test-claim: A household week with every model route off matches pure routine decision and
//   diversity bytes through the native owner
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { canonicalBytes, restoreNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import type { RoutineDiversityDeclaration } from "../../../packages/simulator/src/scenario/document.js";
import {
  RoutineDiversity,
  type RoutineDiversityDecision,
} from "../../../packages/simulator/src/scenario/routine-diversity.js";
import { scenarioDocument } from "./journal-parity.js";
import {
  inspectNativeWorldOwner,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";

const FILE = "apps/runtime/test/routines.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs an unsynchronized household week with every model route disabled",
  () => runNativeWorldOwnerProcess(FILE, "routine-household"),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "matches routine bytes and every week's day with all model routes off",
  async () => {
    await withNativeParityOwner(
      async (owner) => {
        const { document: authoredDay } = await scenarioDocument(
          join(REPO_ROOT, "worlds/routine-household/scenarios/routine-day.json"),
        );
        const day = authoredDay as {
          routineDiversity: RoutineDiversityDeclaration;
          assertions: { id: string; value: unknown }[];
        };
        let reference: Record<string, unknown>;
        const parity = await nativeScenarioParity(owner, "routine-week", {
          compareDecisionsWithoutBeliefs: true,
          onRoutineDecisions(_run, decisions, expected) {
            reference = expected;
            const declared = expected.routineDiversity as {
              from: bigint;
              to: bigint;
              actors: { actorId: string }[];
            };
            const metric = new RoutineDiversity({
              from: declared.from,
              to: declared.to,
              actorIds: declared.actors.map(({ actorId }) => actorId),
            } as RoutineDiversityDeclaration);
            const daily = new RoutineDiversity(day.routineDiversity as RoutineDiversityDeclaration);
            for (const decision of decisions) {
              metric.add(decision as unknown as RoutineDiversityDecision);
              daily.add(decision as unknown as RoutineDiversityDecision);
            }
            expect(canonicalBytes(daily.report())).toEqual(
              canonicalBytes(
                (day.assertions as { id: string; value: unknown }[]).find(
                  (entry) => entry.id === "day-diversity",
                )!.value,
              ),
            );
            expect(canonicalBytes(metric.report())).toEqual(
              canonicalBytes(expected.routineDiversity),
            );
            for (let day = 0; day < 7; day++)
              for (const actor of ["sec.child", "sec.parent"])
                expect(
                  decisions.some(
                    (d) =>
                      d.objectId === actor &&
                      (d.simulationTime as bigint) >= 100000n + BigInt(day) * 86400000n &&
                      (d.simulationTime as bigint) < 100000n + BigInt(day + 1) * 86400000n,
                  ),
                ).toBe(true);
          },
          async inspectRun() {
            expect(
              await owner.sql(
                "SELECT count(*) FROM clockgrove.usage_events WHERE category IN ('model_call','tool_call')",
              ),
            ).toBe("0");
            expect(
              await owner.sql(
                "SELECT coalesce(sum(model_calls),0) FROM clockgrove.run_steps WHERE kind='model_attempt'",
              ),
            ).toBe("0");
            const { document } = (await inspectNativeWorldOwner(owner)).partition;
            expect(
              document.state.lifecycle!.entries.filter((entry) => entry.death === null),
            ).toHaveLength(2);
            const random = restoreNamedRandomState(document.randomState);
            expect(
              canonicalBytes(
                Object.keys(random)
                  .sort()
                  .map((name) => ({
                    name,
                    algorithm: random[name]!.algorithm.algorithm,
                    algorithmVersion: random[name]!.algorithm.version,
                    draws: random[name]!.draws,
                    state: [...random[name]!.state],
                  })),
              ),
            ).toEqual(canonicalBytes((reference.randomState as { after: unknown }).after));
            expect(
              canonicalBytes(
                document.schedules.map((item) => ({
                  scheduleId: item.id,
                  kind: item.kind,
                  dueAt: item.dueAt,
                  payload: item.payload,
                })),
              ),
            ).toEqual(canonicalBytes((reference.schedule as { remaining: unknown }).remaining));
            const rows = JSON.parse(
              await owner.sql(
                "SELECT coalesce(json_agg(payload->'kernelEvent' ORDER BY journal_position),'[]') FROM clockgrove.events WHERE payload ? 'kernelEvent'",
              ),
            ) as unknown[];
            const native = rows.map(
              (event) => decodeCanonicalNode(event) as Record<string, unknown>,
            );
            const pure = reference.events as Record<string, unknown>[];
            const semantic = (event: Record<string, unknown>) => [
              event.type,
              event.simulationTime,
              event.payload,
            ];
            expect(canonicalBytes(native.map(semantic))).toEqual(
              canonicalBytes(pure.map(semantic)),
            );
            expect(
              native.map(
                (event) => (event.attribution as Record<string, unknown>).effectiveActorId,
              ),
            ).toEqual(
              pure.map((event) => (event.attribution as Record<string, unknown>).effectiveActorId),
            );
            expect(
              new Set(
                native.map((event) => (event.attribution as Record<string, unknown>).principalId),
              ),
            ).toEqual(new Set(["principal-runtime"]));
          },
        });
        expect(reportNativeParity(parity)).toEqual([]);
      },
      { modelRoutes: false },
    );
  },
);
