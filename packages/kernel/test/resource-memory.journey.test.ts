// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: A witnessed meal leaves a resource memory only after a salient model score
import {
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  createWorldSchedules,
  DEFAULT_BELIEF_POLICY,
  executeWorldKernel,
  formEpisode,
  learnedCognition,
  perceptionSalience,
  salienceScoringCandidate,
  worldPerceptions,
} from "../src/index.js";
import { movementInput, mover, spatialFixture } from "./spatial.scenario.js";

it("remembers a witnessed meal only when the recorded model score clears the table fallback", async () => {
  const needs = {
    hunger: 5000,
    wetness: 0,
    integratedAt: 0n as SimTimeMs,
    hungerRemainder: 0n,
    wetnessRemainder: 0n,
  };
  const base = await spatialFixture([
    mover("watcher", [0n, 0n], { needs }),
    mover("eater", [4000n, 0n], { needs }),
    mover("dish", [4000n, 0n], { resource: { kind: "food", quantity: 2 } }),
  ]);
  if (base.input.kind !== "command") throw new Error("command fixture required");
  const attribution = { ...base.attribution, effectiveActorId: "eater" };
  const input = movementInput(
    {
      ...base,
      schedules: createWorldSchedules(base.partition.state, base.pack.pack, base.ids),
      attribution,
      input: {
        kind: "command",
        command: {
          ...base.input.command,
          attribution: { ...base.input.command.attribution, effectiveActorId: "eater" },
        },
      },
    },
    "resource.consume",
    { schemaVersion: 1, objectId: "dish", consumerId: "eater", kind: "food", quantity: 1 },
    "meal",
  );
  const result = executeWorldKernel(input, { mode: "test" });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const events = result.result.events.map((kernelEvent) => ({
    kernelEvent,
    eventId: kernelEvent.eventId,
    commandId: "meal",
  }));
  const records = worldPerceptions(base.partition.state, events, {
    policyVersion: "fixture.perception@1",
    actors: ["watcher"],
    modality: "sight",
    modalities: {},
    policy: {
      version: 3,
      modalities: [{ modality: "sight", range: 4000 }],
      access: [],
      attention: [],
      occlusions: [],
      subscribers: [],
      viewers: [],
    },
  });
  expect(records.map(({ draft }) => draft.type)).toEqual(["PerceptionRecorded"]);
  const { draft } = records[0]!;
  const perception = decodePerceptionRecorded(draft.payload);
  expect(perception).toMatchObject({
    sourceEventType: "resource.consumed",
    perceived: { actorId: "eater", targetId: "dish" },
  });
  expect(perceptionSalience(perception)).toEqual({ score: 3, reason: "witness" });
  expect(salienceScoringCandidate(perception)).toBe(true);
  expect(formEpisode(draft, { score: 3, modelVersion: "fixture" })).toBeUndefined();
  const accepted = formEpisode(draft, { score: 6, modelVersion: "fixture" })!;
  const episode = decodeEpisodeRecorded(accepted.payload);
  expect(episode.salience).toEqual({
    policyVersion: "clockgrove-salience-model@1",
    score: 6,
    threshold: 4,
    reason: "witness",
  });
  expect(
    formEpisode(draft, {
      score: episode.salience.score,
      modelVersion: episode.provenance.modelVersion,
    }),
  ).toEqual(accepted);
  const { entries } = learnedCognition("watcher", [], [episode], DEFAULT_BELIEF_POLICY);
  expect(entries.find((entry) => entry.targetObjectId === "dish")).toMatchObject({
    kind: "memory",
    actorId: "watcher",
    ref: `learned:${episode.episodeId}#dish`,
  });
});
