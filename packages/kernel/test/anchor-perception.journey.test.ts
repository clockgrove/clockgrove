// test-tier: 0
// test-seconds: 0.1
// test-claim: Anchors and characters see a drop locally and hear it through one open exit at
//   reduced detail

import type { ObjectId, SimTimeMs, SpaceId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  foldWorldPerceptions,
  type PerceptionSourceEvent,
  perceiveVisitorUse,
  perceptionPolicyOf,
  resolveAnchoredPerception,
  resolveVisitorSpeechAudience,
} from "../src/index.js";
import { climber, mover, spatialFixture } from "./spatial.scenario.js";

it("shares a dropped object's local sight and one-exit reduced sound with character cognition", async () => {
  const input = await spatialFixture([
    mover("porter", [0n, 0n], { containment: { kind: "object", capacity: 1 } }),
    mover("coin", [0n, 0n], {
      containment: { kind: "object", capacity: 1, containerId: "porter" as ObjectId },
    }),
    mover("witness", [0n, 0n]),
    { ...climber("listener"), spaceId: "hall" as SpaceId },
    mover("distant", [0n, 0n], { spaceId: "outside" as SpaceId }),
  ]);
  const state = input.partition.state;
  const source: PerceptionSourceEvent = {
    eventId: "drop",
    commandId: "remove",
    kernelEvent: {
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      attribution: input.attribution,
      policyVersions: input.policies.policyVersions,
      simulationTime: state.simulationTime,
      schemaVersion: 1,
      type: "containment.removed",
      payload: { objectId: "coin" as ObjectId, containerId: "porter" as ObjectId },
    },
  };
  const policy = perceptionPolicyOf([
    {
      id: "rooms",
      version: 1,
      value: {
        type: "clockgrove.visitor-policy",
        schemaVersion: 1,
        spaces: [
          { id: "zone", exits: [{ to: "hall" }, { to: "locked" }] },
          { id: "hall", exits: [{ to: "outside" }] },
          { id: "locked", denyEntry: "closed", exits: [] },
          { id: "outside", exits: [] },
        ],
      },
    },
    {
      id: "senses",
      version: 1,
      value: {
        type: "clockgrove.perception-policy",
        schemaVersion: 1,
        actors: ["witness", "listener", "distant"],
        modality: "sight",
        modalities: {},
        policy: {
          version: 3,
          modalities: [
            { modality: "sight", range: 10 },
            { modality: "sound", range: 1 },
          ],
          viewers: [],
          subscribers: [],
          attention: [],
          occlusions: [],
          access: [],
        },
      },
    },
  ])!;
  const folded = foldWorldPerceptions(state, [source], policy);
  const simulationTime = 9_007_199_254_740_993n as SimTimeMs;
  const heard = perceiveVisitorUse(
    { ...folded.state, simulationTime },
    { eventId: "strike", commandId: "use", targetId: "coin", spaceId: "zone" },
    policy,
  );
  expect(
    heard.filter(({ draft }) => draft.actorId === "witness").map(({ draft }) => draft),
  ).toMatchObject([
    {
      type: "PerceptionRecorded",
      simulationTime,
      payload: { perceived: { simulationTime: Number.MAX_SAFE_INTEGER } },
    },
    {
      type: "EpisodeRecorded",
      simulationTime,
      payload: { simulationTime: Number.MAX_SAFE_INTEGER },
    },
  ]);
  const read = (
    spaceId: string,
    ceiling: "full" | "reduced" | "none" = "full",
    observerId = "persona:reader",
  ) =>
    resolveAnchoredPerception(
      folded.state,
      source,
      policy,
      { spaceId, observerId, ceiling },
      "no-visitor-map",
    );
  const resolverVersion = "clockgrove-audience-resolver@3";
  const local = {
    modality: "sight",
    detailLevel: "full",
    reasonCode: "space-contents",
    resolverVersion,
  };
  const adjacent = {
    modality: "sound",
    detailLevel: "reduced",
    reasonCode: "nearby-peer",
    resolverVersion,
  };
  const participants = { actorId: "coin", targetId: "porter" };
  expect(
    folded.perceptions
      .filter(({ draft }) => draft.type === "PerceptionRecorded")
      .map(({ draft }) => [draft.actorId, draft.payload]),
  ).toEqual([
    [
      "listener",
      expect.objectContaining({
        ...adjacent,
        perceived: { spaceId: "hall", regionIds: [], simulationTime: 0 },
      }),
    ],
    [
      "witness",
      expect.objectContaining({
        ...local,
        perceived: { ...participants, spaceId: "zone", regionIds: [], simulationTime: 0 },
      }),
    ],
  ]);
  const subscribed = foldWorldPerceptions(state, [source], {
    ...policy,
    policy: {
      ...policy.policy,
      subscribers: [{ observerId: "listener" }, { observerId: "distant" }],
    },
  });
  for (const actorId of ["listener", "distant"]) {
    expect(
      subscribed.perceptions.find(({ draft }) => draft.actorId === actorId)?.draft,
    ).toMatchObject({
      type: "PerceptionRecorded",
      payload: { ...local, reasonCode: "explicit-subscriber" },
    });
  }
  expect(read("zone")).toEqual({ ...local, ...participants, spaceId: "zone", simulationTime: 0n });
  expect(read("hall")).toEqual({ ...adjacent, spaceId: "hall", simulationTime: 0n });
  expect(read("zone", "reduced")).toEqual({
    ...local,
    detailLevel: "reduced",
    spaceId: "zone",
    simulationTime: 0n,
  });
  expect(read("zone", "none")).toBeUndefined();
  expect(read("zone", "full", "porter")).toBeUndefined();
  expect(read("outside")).toBeUndefined();
  expect(read("locked")).toBeUndefined();
});

it("limits visitor quotes to attentive witnesses with full access through the speech modality", async () => {
  const { partition } = await spatialFixture(
    ["listener", "watcher", "denied", "reduced", "witness"].map((id) => mover(id, [0n, 0n])),
  );
  const policy = {
    version: 3,
    modalities: [
      { modality: "sound", range: 1 },
      { modality: "sight", range: 1 },
    ],
    viewers: [],
    subscribers: [],
    attention: [{ observerId: "watcher", modality: "sound" }],
    occlusions: [{ observerId: "listener", modality: "sight" }],
    access: [
      { observerId: "denied", effect: "deny" },
      { observerId: "reduced", effect: "reduce" },
    ],
  };
  const heard = (modality: "sound" | "sight") =>
    resolveVisitorSpeechAudience(partition.state, "zone", "guest", modality, policy);
  expect(heard("sound")).toEqual(new Set(["listener", "witness"]));
  expect(heard("sight")).toEqual(new Set(["watcher", "witness"]));
});
