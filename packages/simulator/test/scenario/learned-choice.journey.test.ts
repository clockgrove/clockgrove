import { join } from "node:path";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { createSimulatorPackPorts } from "../../src/index.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports, run, runOk } from "./harness.js";

type Rec = Record<string, any>;

// The reference pack's keeper eats at the trash can, then decides hungry at 8766586047; the belief
// that meal forms settles before that call (docs/485-belief-golden-review.md).
const TRASH_CAN_BELIEF = "belief:f594a2a4903822776ec763a39403d99bb483bc10c83cf2fc4b5d25136cc01366";

let source: unknown;
let artifact: unknown;
let document: Rec;

beforeAll(async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`reference build failed: ${JSON.stringify(built.error)}`);
  source = pack.source;
  artifact = built.value.artifact;
  const file = pack.scenarios.find((entry) => entry.name === "rain-shelter-comfort");
  if (file === undefined) throw new Error("rain-shelter-comfort is missing");
  // Learning apart from the pack's rules, which run by default since issue 525.
  document = { ...(decodeResource(file.bytes, "rain-shelter-comfort.json") as Rec), rules: "off" };
}, 120_000);

const hungryChoice = (bundle: Rec) => {
  const main = bundle.runs[0];
  const decision = main.decisions.find(
    (entry: Rec) =>
      entry.decision.objectId === "fixture.keeper" && entry.decision.simulationTime === 8766586047n,
  ).decision;
  return { main, decision };
};

describe("cognition settled by the scenario runner", () => {
  it("forms the keeper's belief after a call and gives it to the next hungry decision", async () => {
    const { main, decision } = hungryChoice(
      (await runOk({ artifact, source, scenario: document })).bundle,
    );
    expect(main.cognition.beliefPolicy).toBe("fixture.belief@1");
    expect(main.cognition.learning).toBe("on");
    const [first] = main.cognition.beliefs;
    expect([first.beliefId, first.revision, first.confidence, first.status]).toEqual([
      TRASH_CAN_BELIEF,
      1,
      7500,
      "active",
    ]);
    expect(main.cognition.episodes.map((episode: Rec) => episode.episodeId)).toContain(
      first.episodeId,
    );
    expect(decision.selectedAction).toEqual({
      kind: "seek-food",
      targetObjectId: "fixture.trash-can",
    });
    expect(decision.beliefRefs).toEqual([`learned:${TRASH_CAN_BELIEF}@1`]);
    expect(decision.memoryRefs).toContain(`learned:${first.episodeId}`);
  });

  it("forms no belief and keeps the scripted choice when the scenario opts out", async () => {
    const { main, decision } = hungryChoice(
      (await runOk({ artifact, source, scenario: { ...document, learning: "off" } })).bundle,
    );
    expect(main.cognition.learning).toBe("off");
    expect(main.cognition.beliefs).toEqual([]);
    expect(main.cognition.episodes.length).toBeGreaterThan(0);
    expect(decision.selectedAction).toEqual({
      kind: "seek-food",
      targetObjectId: "fixture.snack-dish",
    });
    expect([...decision.beliefRefs, ...decision.memoryRefs].join()).not.toContain("learned:");
  });

  it("refuses any learning value but off", async () => {
    const result = await run({ artifact, source, scenario: { ...document, learning: "on" } });
    expect(result.ok ? null : [result.error.code, result.error.path]).toEqual([
      "MALFORMED_INPUT",
      "scenario.learning",
    ]);
  });
});
