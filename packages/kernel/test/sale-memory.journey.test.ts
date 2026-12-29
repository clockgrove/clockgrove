// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A resident sale leaves a replayable story with each witness, even across a place crossing.
import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import { createWorldState, reduceWorldEvent, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  createWorldSchedules,
  executeWorldKernel,
  LiveWorld,
  type WorldKernelInput,
  worldPerceptions,
} from "../src/index.js";
import { containmentInput } from "./containment.scenario.js";
import { advanceInput } from "./environment.scenario.js";
import { shop } from "./shop.scenario.js";

it("remembers only a seen sale and carries the witness's story to another place", async () => {
  const world = await shop();
  const buyer = world.state.entities.find((row) => row.objectId === "buyer")!;
  const { spaceId, pose, archetypeId } = buyer;
  const yard = "yard" as SpaceId;
  const frameId = "yard-ground" as typeof pose.frameId;
  const here = createWorldState({
    ...world.state,
    place: { placeId: "market", first: true },
    entities: [
      ...world.state.entities,
      ...["witness", "away", "screened", "denied"].map((id) => ({
        objectId: id as ObjectId,
        archetypeId,
        pose,
        spaceId: id === "away" ? ("away" as SpaceId) : spaceId,
        conversationMode: "cognitive" as const,
      })),
    ],
  });
  const perception = {
    policyVersion: "sale-test@1",
    actors: ["buyer", "cooper", "witness", "away", "screened", "denied"],
    modality: "sight",
    modalities: {},
    policy: {
      version: 3,
      modalities: [{ modality: "sight", range: 4000 }],
      access: [{ observerId: "denied", effect: "deny" }],
      attention: [],
      occlusions: [{ observerId: "screened", modality: "sight" }],
      subscribers: [],
      viewers: [],
    },
  };
  function act(
    state: WorldState,
    type: string,
    payload: object,
    extra: Partial<WorldKernelInput> = {},
  ) {
    const live = LiveWorld.from(state);
    const base = containmentInput(
      advanceInput({ ...world, state: live.state }, type, state.simulationTime),
      type,
      { schemaVersion: 1, ...payload },
      type,
    );
    if (base.input.kind !== "command") throw new Error("command required");
    const { command } = base.input;
    const by = { effectiveActorId: type === "shop.pay" ? "buyer" : "witness" };
    const result = executeWorldKernel(
      {
        ...base,
        schedules: createWorldSchedules(state, base.pack.pack, base.ids),
        ...extra,
        attribution: { ...base.attribution, ...by },
        input: {
          kind: "command",
          command: { ...command, attribution: { ...command.attribution, ...by } },
        },
      } as unknown as WorldKernelInput,
      { mode: "test", live },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.result.events.reduce(reduceWorldEvent, state).saleStories).toEqual(
      result.result.state.saleStories,
    );
    const replay = LiveWorld.from(state);
    for (const event of result.result.events) replay.replay(event);
    expect(replay.state.saleStories).toEqual(live.state.saleStories);
    return result.result;
  }
  const sale = act(
    here,
    "shop.pay",
    {
      actorId: "buyer",
      payeeId: "cooper",
      purseId: "wallet",
      tillId: "till",
      purpose: "sale",
      quantity: 2,
      unitPrice: 9,
      stockId: "stock",
      receiveId: "basket",
    },
    { salePerception: perception },
  );
  const terms = { quantity: 2, kind: "barrel", money: "shell", unitPrice: 9 };
  const parties = [
    { ...terms, actorId: "buyer", side: "bought" },
    { ...terms, actorId: "cooper", side: "sold" },
  ];
  const seen = { ...terms, actorId: "witness", side: "saw" };
  expect(sale.state.saleStories).toEqual([...parties, seen]);
  const records = worldPerceptions(
    here,
    sale.events.map((kernelEvent) => ({
      kernelEvent,
      eventId: kernelEvent.eventId,
      commandId: "shop.pay",
    })),
    perception,
  );
  expect(
    records
      .flatMap(({ draft }) => (draft.type === "EpisodeRecorded" ? [draft.actorId] : []))
      .sort(),
  ).toEqual(["buyer", "cooper", "witness"]);
  const left = act(
    sale.state,
    "character.go",
    { toSpaceId: yard, reason: "To see the sea." },
    {
      rooms: [
        { id: spaceId, frameId: pose.frameId, exits: [yard] },
        { id: yard, frameId, exits: [] },
      ],
      otherRooms: [{ spaceId: yard, frameId, placeId: "outside" }],
      byCharacter: true,
    },
  );
  expect(left.state.saleStories).toEqual(parties);
  const event = left.events.at(-1);
  if (event?.type !== "place.departed") throw new Error("expected departure");
  expect(event.payload.cargo.saleStories).toEqual([seen]);
  const there = createWorldState({
    ...world.state,
    place: { placeId: "outside" },
    entities: [],
    wellbeing: { ...world.state.wellbeing!, entries: [] },
    spatialFrames: here.spatialFrames.map((frame) => ({ ...frame, frameId })),
  });
  const arrival = act(
    there,
    "place.arrive",
    { departureEventId: event.eventId },
    {
      crossing: {
        departureEventId: event.eventId,
        departedAt: event.simulationTime,
        departure: event.payload,
      },
    },
  );
  expect(arrival.state.saleStories).toEqual([seen]);
  expect(arrival.state.entities).toMatchObject([{ objectId: "witness", spaceId: "yard" }]);
});
