// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: An actor decides on a learned belief as on the equivalent scripted one and keeps the
//   64 best entries
import type { LearnedCognition, LearnedEntry } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import { executeWorldKernel } from "../src/world.js";
import {
  DEFAULT_UTILITY,
  food,
  type ScriptedSpec,
  type UtilitySpec,
  utilityWorld,
  WITH,
} from "./decisions.scenario.js";
import { advanceInput, routineTracesOf, runChain } from "./environment.scenario.js";

// Issue 485: learned beliefs and episodes are routine-decision input beside the scripted ones.

const ACTOR = "t-weather";
/** The bin lies beyond perception, so only cognition makes it a candidate. */
const SPEC: UtilitySpec = WITH({
  items: [food("bin", [8000, 0])],
  utility: { ...DEFAULT_UTILITY, perceptionRange: 1500n },
});
const entry = (ref: string, kind: "belief" | "memory", value: number): LearnedEntry =>
  ({
    ref,
    kind,
    actorId: ACTOR,
    targetObjectId: "bin",
    value,
    effectiveAt: 0n,
  }) as LearnedEntry;
const learned = (entries: readonly LearnedEntry[]): LearnedCognition => ({
  schemaVersion: 1,
  source: "learned",
  entries: [...entries].sort((left, right) => (left.ref < right.ref ? -1 : 1)),
});

async function firstDecision(scripted: readonly ScriptedSpec[], cognition?: LearnedCognition) {
  const world = await utilityWorld({ ...SPEC, scripted });
  const template =
    cognition === undefined ? world.template : { ...world.template, learnedCognition: cognition };
  const trace = routineTracesOf(runChain({ ...world, template }, "decide", 500n))[0]!;
  const bin = trace.candidates.find((candidate) => candidate.action.targetObjectId === "bin")!;
  return { trace, bin };
}

describe("learned cognition as decision input", () => {
  it("decides on a learned belief as on the equivalent scripted one, naming the learned ref", async () => {
    const scripted = await firstDecision([
      { ...entry("scripted:belief:bin", "belief", 7000), effectiveAt: 0n },
    ]);
    const fromLearned = await firstDecision(
      [],
      learned([entry("learned:belief:abc@1", "belief", 7000)]),
    );
    expect(scripted.trace.selectedAction).toEqual({
      kind: "seek-food",
      targetObjectId: "bin",
    });
    expect(fromLearned.trace.selectedAction).toEqual(scripted.trace.selectedAction);
    expect(fromLearned.bin.features.expectation).toBe(7000n);
    expect(fromLearned.bin.score).toBe(scripted.bin.score);
    expect(fromLearned.trace.beliefRefs).toEqual(["learned:belief:abc@1"]);
    expect(scripted.trace.beliefRefs).toEqual(["scripted:belief:bin"]);
  });

  it("lets a learned episode lift not-perceived and set remembered", async () => {
    const without = await firstDecision([]);
    expect(without.bin.excludedReason).toBe("not-perceived");
    const { trace, bin } = await firstDecision(
      [],
      learned([entry("learned:episode:e1", "memory", 2500)]),
    );
    expect(bin.excludedReason).toBeUndefined();
    expect(bin.features.remembered).toBe(10000n);
    expect(bin.features.expectation).toBe(2500n);
    expect(trace.memoryRefs).toEqual(["learned:episode:e1"]);
    expect(trace.beliefRefs).toEqual([]);
  });

  it("keeps the 64 highest-value entries over scripted plus learned", async () => {
    const many = Array.from({ length: 64 }, (_, index) =>
      entry(
        `learned:belief:b${String(index).padStart(2, "0")}@1`,
        "belief",
        index === 7 ? 10 : 100,
      ),
    );
    const { trace, bin } = await firstDecision(
      [{ ...entry("scripted:belief:bin", "belief", 100), effectiveAt: 0n }],
      learned(many),
    );
    expect(trace.beliefRefs).toHaveLength(64);
    expect(trace.beliefRefs).not.toContain("learned:belief:b07@1");
    expect(trace.beliefRefs).toContain("scripted:belief:bin");
    expect(bin.features.expectation).toBe(6400n);
  });

  it.each([
    ["a non-learned ref", [entry("scripted:belief:x", "belief", 1)]],
    [
      "65 entries for one actor",
      Array.from({ length: 65 }, (_, index) =>
        entry(`learned:episode:e${String(index).padStart(2, "0")}`, "memory", 0),
      ),
    ],
  ])(
    "refuses a learned record with %s as invalid-input at learnedCognition",
    async (_, entries) => {
      const world = await utilityWorld(SPEC);
      const outcome = executeWorldKernel(
        {
          ...advanceInput(world, "bad", 500n),
          learnedCognition: learned(entries),
        },
        { mode: "test" },
      );
      expect(outcome).toEqual({
        ok: false,
        error: { code: "invalid-input", path: "learnedCognition" },
      });
    },
  );
});
