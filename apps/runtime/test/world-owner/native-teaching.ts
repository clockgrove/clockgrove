import { fileURLToPath } from "node:url";
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect } from "vitest";
import { scenarioDocument } from "../journal-parity.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { nativeScenarioParity } from "./native-parity.js";

export const elderKitPack = "fixture/reference+elder-and-kit";
const reference = fileURLToPath(
  new URL("../fixtures/elder-teaching-age.reference.json", import.meta.url),
);

// The normal reference begins on day 100, the true elder and kit on day 112. Shift only the
// two absolute rainy-choice deadlines. Each world experiences the same two-minute lesson.
const day = 86_400_000n;
const ageOffset = 12n * day;
async function ageCohortDocument() {
  const file = fileURLToPath(
    new URL(
      "../../../../worlds/fixture/reference/scenarios/elder-teaches-young.json",
      import.meta.url,
    ),
  );
  type Step = { kind: string; key: string; to?: bigint };
  const { document } = await scenarioDocument(file);
  const original = document as { steps: Step[]; variants: { name: string; steps: Step[] }[] };
  const translated: string[] = [];
  const steps = (run: string, plan: Step[]) =>
    plan.map((step) => {
      if (step.kind !== "advance") return step;
      expect(step).toMatchObject({ key: "wet-decision", to: 100n * day + 120_000n });
      translated.push(run);
      return { ...step, to: step.to! + ageOffset };
    });
  const shifted = {
    ...original,
    steps: steps("main", original.steps),
    variants: original.variants.map((variant) => ({
      ...variant,
      steps: steps(variant.name, variant.steps),
    })),
  };
  expect(translated).toEqual(["main", "no-teaching"]);
  return shifted;
}

async function verifyStoredLesson(owner: NativeWorldOwner, run: string) {
  const actor = "fixture.keeper";
  if (run === "main" || run === "no-teaching") {
    const facts =
      await owner.sql(`SELECT concat_ws('|', belief.payload->>'revision', belief.payload->>'confidence',
        belief.payload->'provenance'->>'acquisition', ep.payload->>'sourceEventType', e.event_type,
        ((belief.payload->>'previousRevisionId') IS NOT DISTINCT FROM lag(belief.event_id) OVER (ORDER BY belief.actor_sequence))::text)
      FROM clockgrove.cognitive_events belief
      JOIN clockgrove.cognitive_events ep ON ep.event_type='EpisodeRecorded' AND ep.actor_id=belief.actor_id
        AND ep.tenant_id=belief.tenant_id AND ep.payload->>'episodeId'=belief.payload->>'episodeId'
      JOIN clockgrove.events e ON e.tenant_id=ep.tenant_id AND e.event_id=ep.payload->>'sourceEventId'
      WHERE belief.actor_id='${actor}' AND belief.event_type='BeliefRevised'
        AND belief.payload->'proposition'->>'relation'='shelters' AND belief.payload->'proposition'->>'subject'='fixture.porch'
      ORDER BY belief.actor_sequence LIMIT 2`);
    if (run === "main")
      expect(facts.split("\n")).toEqual([
        "1|75|testimony|social.told|social.told|true",
        "2|1075|direct-perception|movement.completed|movement.completed|true",
      ]);
    else expect(facts).not.toContain("|testimony|");
  } else {
    const witnessed =
      await owner.sql(`SELECT count(DISTINCT marker.event_id), count(DISTINCT ep.event_id), count(DISTINCT belief.event_id)
      FROM clockgrove.events marker JOIN clockgrove.events meal ON meal.tenant_id=marker.tenant_id
        AND meal.command_id=marker.command_id AND meal.event_id=marker.causation_id AND meal.event_type='resource.consumed'
      LEFT JOIN clockgrove.cognitive_events ep ON ep.tenant_id=marker.tenant_id AND ep.event_type='EpisodeRecorded'
        AND ep.actor_id='${actor}' AND ep.payload->>'sourceEventId'=marker.event_id
      LEFT JOIN clockgrove.cognitive_events belief ON belief.tenant_id=ep.tenant_id AND belief.actor_id=ep.actor_id
        AND belief.event_type='BeliefRevised' AND belief.payload->>'episodeId'=ep.payload->>'episodeId'
        AND belief.payload->'provenance'->>'acquisition'='direct-perception' AND belief.payload->>'confidence'='7500'
      WHERE marker.event_type='social.demonstrated'`);
    expect(witnessed).toBe(run === "witnessed-demonstration" ? "1|1|1" : "1|0|0");
  }
  if (owner.packName === elderKitPack && run === "main") {
    const row = await owner.sql(
      `SELECT document::text FROM clockgrove.partition_states WHERE space_id='${owner.scope.spaceId}'`,
    );
    const document = decodeCanonicalNode(JSON.parse(row)) as {
      state: { lifecycle: { entries: { objectId: string; stageIndex: number; bornAt: bigint }[] } };
    };
    expect(document.state.lifecycle.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ objectId: "fixture.companion", bornAt: 0n, stageIndex: 3 }),
        expect.objectContaining({
          objectId: "fixture.keeper",
          bornAt: 92n * 86_400_000n,
          stageIndex: 0,
        }),
      ]),
    );
  }
}

export async function nativeTeachingLesson(owner: NativeWorldOwner) {
  const aged = owner.packName === elderKitPack;
  const runs = await nativeScenarioParity(owner, "elder-teaches-young", {
    rules: true,
    compareDecisionsWithoutBeliefs: true,
    ...(aged ? { referenceFile: reference, sourceDocument: await ageCohortDocument() } : {}),
    inspectRun: (run) => verifyStoredLesson(owner, run),
  });
  expect(runs.map((run) => run.run)).toEqual([
    "main",
    "no-teaching",
    "witnessed-demonstration",
    "missed-demonstration",
  ]);
  const wake = 8_640_015_652n + (aged ? ageOffset : 0n);
  expect(runs[0]?.learned?.actual).toContain(
    `fixture.keeper ${wake} {"kind":"seek-shelter","targetObjectId":"fixture.porch"} beliefs=learned:belief:`,
  );
  expect(runs[1]?.learned?.actual).toContain(
    `fixture.keeper ${wake} {"kind":"stay"} beliefs= memories=`,
  );
  return runs;
}
