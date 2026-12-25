// test-tier: 2
// test-seconds: 28.6
// test-claim: Omits only recordedAt while retaining exact semantic responses
// test-reason: Nightly (question 3): the same claim on a second runtime or path; the single-path
//   claim is proven in tier 0 or 1.

import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  type WorldCommandResult,
} from "@clockgrove/application";
import { describe, expect, it } from "vitest";
import {
  AUTONOMOUS_MODES,
  type AutonomousCommandObservation,
  autonomousScenarioParity,
  autonomousSemanticResponse,
  reportAutonomousParity,
} from "./world-owner/autonomous-parity.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/autonomous-parity.postgres.test.ts";
// The child runs only its own test: each spawner names it (Vitest's `-t`).
const REPRESENTATIVE_TEST = "compares actual alarm delivery";
const EVICTION_TEST = "keeps the learning fault across an evicted owner";
// fixture/reference runs food-decay-and-conservation through its first consume and that consume's
// retry: 26 of the scenario's 331 revisions (issue 633). The whole scenario runs in every mode in
// autonomous-parity.long-run.test.ts.
const REPRESENTATIVES = [
  ["fixture", "neutral-conformance", undefined],
  ["fixture/reference", "food-decay-and-conservation", "eat-one-again"],
] as const;

it.skipIf(isNativeWorldOwnerChild())(
  "omits only recordedAt while retaining exact semantic responses",
  () => {
    const event = {
      schemaVersion: 2,
      eventId: "semantic-event",
      type: "ResourceChanged",
      tenantId: "semantic-tenant",
      worldId: "semantic-world",
      timelineId: "semantic-timeline",
      partitionId: "semantic-partition",
      streamId: "semantic-stream",
      streamSequence: 3n,
      partitionSequence: 4n,
      journalPosition: 5n,
      simulationTime: 6n,
      commandId: "semantic-command",
      correlationId: "semantic-correlation",
      attribution: {
        effectiveActorId: "semantic-actor",
        causalRootActionId: "semantic-action",
        authorityDecisionId: "semantic-authority",
      },
      policyVersions: { routine: "1" },
      privacyClass: "public_scene",
      payloadHash: "semantic-payload",
      payload: { quantity: 1 },
    };
    const command = {
      commandId: "semantic-command",
      outcome: "committed",
      value: {
        status: "committed",
        revision: "7",
        simulationTime: "6",
        complete: true,
        eventCount: 1,
        stateHash: "semantic-state-hash",
      },
    };
    const expected = { status: 200, body: encodeCanonicalNode({ ...command, events: [event] }) };
    for (const recordedAt of ["2026-10-20T00:00:00.000Z", "2026-10-21T00:00:00.000Z"]) {
      expect(
        autonomousSemanticResponse({
          status: 200,
          body: encodeCanonicalNode({ ...command, events: [{ ...event, recordedAt }] }),
        }),
      ).toEqual(expected);
    }
    const refusal = {
      ...command,
      outcome: "rejected",
      value: {
        status: "refused",
        refusal: {
          code: "precondition-failed",
          check: "resource.available-and-bounded@1",
          path: "payload.quantity",
        },
      },
      events: [],
    };
    expect(autonomousSemanticResponse({ status: 409, body: encodeCanonicalNode(refusal) })).toEqual(
      { status: 409, body: encodeCanonicalNode(refusal) },
    );
    const changed = { ...event, payloadHash: "changed-payload", payload: { quantity: 2 } };
    expect(
      autonomousSemanticResponse({
        status: 200,
        body: encodeCanonicalNode({
          ...command,
          events: [{ ...changed, recordedAt: "2026-10-20T00:00:00.000Z" }],
        }),
      }),
    ).toEqual({ status: 200, body: encodeCanonicalNode({ ...command, events: [changed] }) });
  },
);

// The two packs' children run side by side, each with its own cluster and runtime (issue 633).
describe.concurrent("autonomous native parity representative", () => {
  for (const [pack] of REPRESENTATIVES) {
    it.skipIf(isNativeWorldOwnerChild())(
      `owns bounded ${pack} native runtime and disposable PostgreSQL`,
      async () => {
        // fixture/reference's child also runs the eviction test below: one cluster and bundle.
        await runNativeWorldOwnerProcess(FILE, pack, {
          testNamePattern:
            pack === "fixture/reference"
              ? `${REPRESENTATIVE_TEST}|${EVICTION_TEST}`
              : REPRESENTATIVE_TEST,
        });
      },
      210_000,
    );
  }
  it.skipIf(!isNativeWorldOwnerChild())(
    "compares actual alarm delivery, semantic responses and state hashes with headless execution and the pure reference",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const representative = REPRESENTATIVES.find(([pack]) => pack === owner.packName);
        if (representative === undefined) throw new Error("native representative pack missing");
        const [, scenario, throughStep] = representative;
        const observations: AutonomousCommandObservation[] = [];
        const runs = await autonomousScenarioParity(
          owner,
          scenario,
          (observation) => observations.push(observation),
          throughStep === undefined ? {} : { throughStep },
        );
        expect(runs.map((run) => run.mode)).toEqual([
          "headless",
          "frequent-alarms",
          "long-sleep",
          "workflow-catch-up",
          "redelivery",
          "restart",
          "replacement",
        ]);
        expect(reportAutonomousParity(runs)).toEqual([]);
        const first = runs[0];
        if (first === undefined) throw new Error("missing headless comparator");
        const wrong = "0".repeat(64);
        const extra = first.revision + 1n;
        expect(
          reportAutonomousParity([
            { ...first, expected: wrong, reference: wrong, journalRevision: extra },
          ]),
        ).toEqual([
          `${owner.packName}/${scenario}:main:headless actual ${first.actual} != expected ${wrong}`,
          `${owner.packName}/${scenario}:main:headless semantic ${first.semantic} != reference ${wrong}`,
          `${owner.packName}/${scenario}:main:headless revision ${first.revision} != journal ${extra}`,
        ]);
        if (owner.packName === "fixture/reference") {
          // Caught up through the first delivery (an environment boundary) and run at earned
          // time, the scenario's first consume is accepted in every mode.
          expect(
            observations
              .filter(({ run, authoredStep }) => run === "main" && authoredStep === "eat-one")
              .map((observation) => {
                const result = decodeCanonicalNode(
                  observation.response.body as never,
                ) as WorldCommandResult;
                expect(result.commandId).toBe(observation.commandId);
                return [
                  observation.mode,
                  observation.response.status,
                  result.outcome,
                  result.events.map((event) => event.type),
                ];
              }),
          ).toEqual(
            AUTONOMOUS_MODES.map((mode) => [mode, 200, "committed", ["resource.consumed"]]),
          );
        } else {
          let semanticCalls = 0;
          let expectedResponse: Awaited<ReturnType<NativeWorldOwner["submit"]>> | undefined;
          const mismatch = { status: 409, body: { error: "semantic-response-negative-control" } };
          const failure = await autonomousScenarioParity(
            {
              ...owner,
              submit: async (...args) => {
                const response = await owner.submit(...args);
                if (args[0].type === "world.weather.set") {
                  semanticCalls += 1;
                  if (semanticCalls === 1) expectedResponse = autonomousSemanticResponse(response);
                  if (semanticCalls === 2) return mismatch;
                }
                return response;
              },
            },
            scenario,
          ).catch((error: unknown) => error);
          expect(semanticCalls).toBe(2);
          expect(expectedResponse?.status).toBe(200);
          expect(failure).toMatchObject({ actual: mismatch, expected: expectedResponse });
        }
      });
    },
    180_000,
  );
});

// Issue 616. The owner idles while the runner computes a scenario's pure advance, and workerd evicts
// an idle owner: death-and-successor's 27-day advance idled it past that in a loaded Qualification
// run, and its new incarnation, which had forgotten the perception fault, learned and diverged. Here
// the eviction is forced at that point, after the fault is set and before any due work, on
// favorite-snack-house, which learns the same way in a fifth of the time; the run still matches the
// pure reference. It runs in the fixture/reference representative's child, after the representative,
// on a runtime of its own.
describe("autonomous native parity across an evicted owner", () => {
  it.skipIf(!isNativeWorldOwnerChild())(
    "keeps the learning fault across an evicted owner in frequent-alarms mode",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const runs = await autonomousScenarioParity(owner, "favorite-snack-house", undefined, {
          modes: ["frequent-alarms"],
          evictAfterStart: true,
        });
        expect(runs.map(({ semantic, reference }) => semantic === reference)).toEqual([true]);
      });
    },
    60_000,
  );
});
