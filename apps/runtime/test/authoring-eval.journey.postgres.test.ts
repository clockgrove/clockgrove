import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type AuthoringWorkflowSnapshot,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
import { expect, it } from "vitest";
import { authoringRequests } from "./authoring-compiler-fixtures.js";
import { authoringPhysicalState } from "./world-owner/authoring.js";
import { nativeAuthoringFixture } from "./world-owner/authoring-workflow.js";
import { fundedPondEdit } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/authoring-eval.journey.postgres.test.ts";
it("meets the approved authoring rubric with paired native previews and literal clarifications", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock");
  await withNativeWorldOwner(
    async (owner) => {
      let cost = 0;
      let previews = 0;
      let clarifications = 0;
      let assumptions = 0;
      for (const fixture of authoringRequests) {
        const hand = await nativeAuthoringFixture(
          owner,
          `eval-hand-${fixture.id}`,
          false,
          "kind" in fixture && fixture.kind === "pond" ? fundedPondEdit() : undefined,
        );
        const raw = decodeCanonicalNode(
          JSON.parse(
            await hand.truth(
              "SELECT request::text FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
            ),
          ),
        ) as { changeset: Record<string, unknown> };
        const id = `eval-compiler-${fixture.id}`;
        const proposal = {
          ...raw.changeset,
          changesetId: id,
          source: { kind: "compiler", authorRef: "principal-runtime" },
          compiler: { name: "world-changeset", version: "1" },
          ...("question" in fixture
            ? {
                operations: [],
                requiredGrants: [],
                questions: [
                  {
                    id: "q1",
                    text: fixture.question,
                    options: [
                      { id: "one", label: "First" },
                      { id: "two", label: "Second" },
                    ],
                    answer: null,
                  },
                ],
              }
            : {}),
        };
        const invoke = async (route: string) => {
          const response = await owner.request(`/authoring/${route}`, {
            ...hand.scope,
            applicationRunId: id,
            commandId: `${id}:${route}`,
            now: "101",
            request: fixture.request,
            output: JSON.stringify({ changeset: JSON.stringify(encodeCanonicalNode(proposal)) }),
          });
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          return decodeCanonicalNode(response.body as never) as AuthoringWorkflowSnapshot;
        };
        expect((await invoke("register-compiler")).state).toBe("requested");
        const compiled = await invoke("run");
        const receipt = JSON.parse(
          await owner.sql(
            `SELECT event->>'compilation' FROM clockgrove.authoring_workflow_transitions WHERE run_id='${id}' AND event ? 'compilation'`,
          ),
        );
        const changeset = decodeCanonicalNode(receipt.changeset) as {
          assumptions: unknown[];
          questions: { text: string }[];
          operations: unknown[];
        };
        expect(changeset.assumptions).toEqual([]);
        assumptions += changeset.assumptions.length;
        cost += receipt.evidence.calls.reduce(
          (sum: number, call: { costMicrousd: number }) => sum + call.costMicrousd,
          0,
        );
        if ("question" in fixture) {
          expect(compiled.state).toBe("clarification_wait");
          expect(changeset.questions.map((q) => q.text)).toEqual([fixture.question]);
          expect(changeset.operations).toEqual([]);
          expect(compiled.evidence.branchTimelineId).toBeUndefined();
          clarifications++;
        } else {
          expect(compiled.state).toBe("review_wait");
          const edited = await hand.call("run");
          expect(edited.state).toBe("review_wait");
          const physical = async (snapshot: AuthoringWorkflowSnapshot) => {
            const state = await authoringPhysicalState(
              owner,
              hand.scope,
              snapshot.evidence.branchTimelineId!,
            );
            return {
              weather: state.weather,
              entities: state.entities,
              assetBindings: state.assetBindings,
              spatialRegions: state.spatialRegions,
            };
          };
          const actual = await physical(compiled);
          expect(actual).toEqual(await physical(edited));
          previews++;
          if (fixture.kind === "rain") expect(actual.weather.rainIntensity).toBe(2500);
          else
            expect(actual.entities.find((e) => e.objectId === "pond-1")?.resource?.quantity).toBe(
              500,
            );
        }
      }
      expect(cost).toBe(0);
      const rubric = {
        rubric: "Kirk-2026-12-07",
        compileValidity: { passed: previews, total: 2 },
        clarificationQuality: { passed: clarifications, total: 2 },
        unsupportedAssumptionRate: assumptions / authoringRequests.length,
        previewSuccess: { passed: previews, total: 2 },
        costMicrousd: { compiler: cost, handAuthored: 0 },
        costScope: "offline model cost; excludes human labor",
      };
      expect(rubric).toEqual({
        rubric: "Kirk-2026-12-07",
        compileValidity: { passed: 2, total: 2 },
        clarificationQuality: { passed: 2, total: 2 },
        unsupportedAssumptionRate: 0,
        previewSuccess: { passed: 2, total: 2 },
        costMicrousd: { compiler: 0, handAuthored: 0 },
        costScope: "offline model cost; excludes human labor",
      });
      const evidence = process.env.CLOCKGROVE_WAVE7_NATIVE_EVIDENCE;
      if (evidence)
        await writeFile(
          path.join(evidence, "authoring-eval.rubric.json"),
          JSON.stringify({
            file,
            name: "meets the approved authoring rubric with paired native previews and literal clarifications",
            rubric,
          }) + "\n",
        );
      process.stdout.write(JSON.stringify(rubric));
    },
    { modelRoutes: false },
  );
}, 30000);
