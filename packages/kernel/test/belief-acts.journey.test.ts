// test-tier: 0
// test-seconds: 5
// test-claim: A character looks for, takes and puts a thing because of a belief it was told, true or
//   false, never without one, and the record leads from the act back to the telling; on a live world
//   each step and each replayed event gives the same without the whole world being read

import {
  type BeliefRevisedPayload,
  type EpisodeRecordedPayload,
  type ObjectId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  applyBeliefAct,
  createWorldState,
  type DecisionTrace,
  reduceWorldEvent,
  replayWorldEvents,
  type WorldEntity,
  type WorldEvent,
} from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import {
  type BeliefHistoryRevision,
  DEFAULT_BELIEF_POLICY,
  executeWorldKernel,
  foldWorldCognition,
  LiveWorld,
  learnedCognition,
  type OutOfReach,
  type WorldKernelInput,
  type WorldKernelOutcome,
  type WorldPerceptionPolicy,
  type WorldSemanticEvent,
  worldLearnedCognition,
} from "../src/index.js";
import { beliefActAt } from "../src/world/belief-acts.js";
import { shelter, utilityWorld, WITH } from "./decisions.scenario.js";
import { advanceInput, type EnvironmentWorld, routineTracesOf } from "./environment.scenario.js";
import {
  lifeChain,
  lifecycleSample,
  lifeWorldFromSample,
  SURE_SPEC,
} from "./lifecycle.scenario.js";
import { listWalks } from "./list-walks.js";
import { movementInput } from "./spatial.scenario.js";

const seeker = "seeker";
const teller = "teller";
const thing = "lantern";
/** Something in a room no one is in. */
const FAR = "z-far";
const CHEST = "chest";
const SCHEMA = { schemaVersion: 1 } as const;

const perception: WorldPerceptionPolicy = {
  policyVersion: "test.perception@1",
  actors: [seeker, teller],
  modality: "social",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "social", range: 2000 }],
    access: [],
    attention: [],
    occlusions: [],
    subscribers: [],
    viewers: [],
  },
};

type Want = Readonly<{ want: "look" | "take" | "put"; placeId?: string }>;

/** Food in the attic, which a decision's trace lists wherever it is. */
const FAR_FOOD = "z-food";

/** Something to keep a thing in that can itself be carried off, and what it is really inside. */
type Bag = Readonly<{ at: readonly [string, string]; in?: string }>;

/** Two people at a crossing, a shed and a porch, and a lantern really on the porch. */
async function village(want: Want, lanternIn = "porch", bag?: Bag): Promise<EnvironmentWorld> {
  const at = { porch: ["0", "4000"], shed: ["4000", "0"], bag: bag?.at }[lanternIn]!;
  return utilityWorld(
    WITH({
      actors: [
        [seeker, null],
        [teller, null],
      ],
      items: [shelter("crossing", [0, 0]), shelter("porch", [0, 4000]), shelter("shed", [4000, 0])],
      wants: [{ actorId: seeker, thingId: thing, weight: 10000, ...want }],
      holds: {
        [seeker]: { kind: "object", capacity: 1 },
        [teller]: { kind: "object", capacity: 1 },
        porch: { kind: "object", capacity: 2 },
        shed: { kind: "object", capacity: 2 },
      },
      things: [
        ...(bag === undefined
          ? []
          : [
              {
                objectId: "bag",
                archetypeId: "reference.bowl@1",
                pose: { frameId: "zone-ground", frameVersion: 1, coordinates: bag.at },
                spaceId: "zone",
                containment: {
                  kind: "object",
                  capacity: 1,
                  ...(bag.in === undefined ? {} : { containerId: bag.in }),
                },
              },
            ]),
        {
          objectId: thing,
          archetypeId: "reference.bowl@1",
          pose: { frameId: "zone-ground", frameVersion: 1, coordinates: at },
          spaceId: "zone",
          containment: { kind: "object", capacity: 1, containerId: lanternIn },
        },
        {
          objectId: FAR,
          archetypeId: "reference.bowl@1",
          pose: { frameId: "zone-ground", frameVersion: 1, coordinates: ["0", "0"] },
          spaceId: "attic",
        },
        {
          objectId: CHEST,
          archetypeId: "reference.bowl@1",
          pose: { frameId: "zone-ground", frameVersion: 1, coordinates: ["0", "0"] },
          spaceId: "attic",
          containment: { kind: "object", capacity: 1 },
        },
      ],
    }),
  );
}

/** The same call on a live world runs on a part of it, as do its events replayed one by one. */
function agreesLive(input: WorldKernelInput, outcome: WorldKernelOutcome): void {
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  // In test mode the kernel itself refuses a place that differs from the whole world.
  for (const mode of ["test", "production"] as const) {
    const live = LiveWorld.from(input.partition.state);
    const partition = { ...input.partition, state: live.current };
    const again = executeWorldKernel({ ...input, partition }, { mode, live });
    if (!again.ok) throw new Error(JSON.stringify(again.error));
    expect(again.result.events).toEqual(outcome.result.events);
    if (mode === "production") {
      const read = new Set(again.result.access!.reads.map(([, key]) => key));
      expect(read.has(FAR)).toBe(false);
      if (outcome.result.decisionDrafts.length === 0) expect(read.has(FAR_FOOD)).toBe(false);
    }
    expect(live.state).toEqual(outcome.result.state);
  }
  const replayed = LiveWorld.from(input.partition.state);
  for (const event of outcome.result.events) {
    const { reads } = replayed.replay(event as WorldEvent);
    expect(reads.some(([, key]) => key === FAR)).toBe(false);
  }
  expect(replayed.state).toEqual(outcome.result.state);
}

/** One world and everything its characters have come to remember and believe. */
class Life {
  events: WorldSemanticEvent[] = [];
  revisions: BeliefHistoryRevision[] = [];
  episodes: { owner: string; payload: EpisodeRecordedPayload }[] = [];
  decisions: DecisionTrace[] = [];
  /** The kinds of the events of each step nobody decided in. */
  undecided: string[] = [];
  readonly start;
  /** The world as the teller left it, and the events before then. */
  leftFrom: EnvironmentWorld["state"] | undefined;
  #left = 0;
  constructor(
    public world: EnvironmentWorld,
    readonly outOfReach?: OutOfReach,
    readonly senses: WorldPerceptionPolicy = perception,
  ) {
    this.start = world.state;
  }

  #run(input: WorldKernelInput) {
    const before = this.world.state;
    const learnedCognition = worldLearnedCognition(
      [seeker, teller],
      this.held(),
      [],
      DEFAULT_BELIEF_POLICY,
    );
    const asked = {
      ...input,
      learnedCognition,
      ...(this.outOfReach === undefined ? {} : { outOfReach: this.outOfReach }),
    };
    const outcome = executeWorldKernel(asked, { mode: "test" });
    agreesLive(asked, outcome);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    const { result } = outcome;
    expect(result.complete).toBe(true);
    const folded = foldWorldCognition(
      before,
      result.events.map((kernelEvent) => ({
        kernelEvent,
        eventId: kernelEvent.eventId,
        commandId: kernelEvent.commandId,
      })),
      this.senses,
      {
        scope: { worldId: before.worldId, timelineId: before.timelineId },
        policy: DEFAULT_BELIEF_POLICY,
        history: this.revisions,
      },
    );
    this.revisions.push(...folded.revisions);
    for (const { draft } of folded.perceptions)
      if (draft.type === "EpisodeRecorded")
        this.episodes.push({
          owner: draft.actorId,
          payload: draft.payload as unknown as EpisodeRecordedPayload,
        });
    this.decisions.push(...routineTracesOf({ calls: [{ input, outcome }] }));
    this.events.push(...result.events);
    if (result.decisionDrafts.length === 0)
      this.undecided.push(...result.events.map(({ type }) => type));
    this.world = { ...this.world, state: result.state, schedules: result.schedules };
    return result;
  }

  /** The latest revision of each belief. */
  held(): BeliefRevisedPayload[] {
    return [...new Map(this.revisions.map(({ payload }) => [payload.beliefId, payload])).values()];
  }

  tell(placeId: string, id = "told") {
    const base = advanceInput(this.world, id, this.world.state.simulationTime + 1n);
    if (base.input.kind !== "command") throw new Error("command fixture required");
    const command = {
      ...base.input.command,
      attribution: { ...base.input.command.attribution, effectiveActorId: teller },
    };
    this.#run(
      movementInput(
        {
          ...base,
          attribution: { ...base.attribution, effectiveActorId: teller },
          input: { kind: "command", command },
        },
        "social.tell",
        { ...SCHEMA, recipientId: seeker, subjectId: thing, relation: "is-at", placeId },
        id,
      ) as unknown as WorldKernelInput,
    );
    return this;
  }

  /** The teller picks the bag up and walks out with it into the yard, by a rule of its own. */
  carryOff() {
    const entities = this.world.state.entities.map((entity) =>
      entity.objectId === "bag"
        ? { ...entity, containment: { ...entity.containment!, containerId: teller as never } }
        : entity,
    );
    this.world = { ...this.world, state: { ...this.world.state, entities } };
    this.leftFrom = this.world.state;
    this.#left = this.events.length;
    const base = advanceInput(this.world, "leave", this.world.state.simulationTime + 1n);
    if (base.input.kind !== "command") throw new Error("command fixture required");
    const command = {
      ...base.input.command,
      attribution: { ...base.input.command.attribution, effectiveActorId: teller },
    };
    this.#run({
      ...(movementInput(
        {
          ...base,
          attribution: { ...base.attribution, effectiveActorId: teller },
          input: { kind: "command", command },
        },
        "character.go",
        { ...SCHEMA, toSpaceId: "yard", reason: "Someone is calling outside." },
        "leave",
      ) as unknown as WorldKernelInput),
      rooms: [
        { id: "zone", frameId: "zone-ground", exits: ["yard"] },
        { id: "yard", frameId: "zone-ground", exits: ["zone"] },
      ],
    });
    return this;
  }

  /** Steps of one second unless said, each reading what was learned before it, as a hosted world advances. */
  live(seconds: number, stepMs = 1000n) {
    const until = this.world.state.simulationTime + BigInt(seconds * 1000);
    while (this.world.state.simulationTime < until) {
      const target = this.world.state.simulationTime + stepMs;
      this.#run(advanceInput(this.world, `advance-${target}`, target));
    }
    return this;
  }

  sinceLeft() {
    return this.events.slice(this.#left);
  }

  acts() {
    return this.events.flatMap((event) => (event.type === "belief.acted" ? [event] : []));
  }

  where(id = thing): WorldEntity {
    return this.world.state.entities.find((entity) => entity.objectId === id)!;
  }
}

describe("acting on a belief", () => {
  it("goes to look where it was told, is wrong, and learns so; the record leads back to the telling", async () => {
    const life = new Life(await village({ want: "look" })).tell("shed").live(12);

    const [act, ...again] = life.acts();
    expect(act!.payload).toMatchObject({
      actorId: seeker,
      act: "look-for",
      objectId: thing,
      placeId: "shed",
      outcome: "missing",
    });
    expect(again).toEqual([]);
    expect(life.where(seeker).pose.coordinates).toEqual([4000n, 0n]);

    // The act names its belief, the belief its episode, and the episode the telling.
    const { beliefRef } = act!.payload;
    expect(life.decisions.some(({ beliefRefs }) => beliefRefs.includes(beliefRef))).toBe(true);
    const cited = life.revisions.find(
      ({ payload }) => `learned:${payload.beliefId}@${payload.revision}` === beliefRef,
    )!.payload;
    expect(cited).toMatchObject({
      proposition: { subject: thing, relation: "is-at", object: "shed" },
      provenance: { ownerActorId: seeker, acquisition: "testimony", epistemic: "hearsay" },
    });
    const telling = life.events.find((event) => event.type === "social.told")!;
    expect(
      life.episodes.find(({ payload }) => payload.episodeId === cited.episodeId)!.payload,
    ).toMatchObject({ sourceEventId: telling.eventId, label: "hearsay" });

    // What it saw there undoes the belief, by a later revision of the same one.
    expect(life.held().find(({ beliefId }) => beliefId === cited.beliefId)).toMatchObject({
      status: "contradicted",
      confidence: 0,
      previousRevisionId: expect.any(String),
    });
  });

  it("chooses alike on a false belief and a true one, and takes the thing only where it is", async () => {
    const lives = await Promise.all(
      ["porch", "shed"].map(async (really) =>
        new Life(await village({ want: "take" }, really)).tell("shed").live(12),
      ),
    );
    const [wrong, right] = lives.map((life) => life.acts()[0]!.payload);
    expect(wrong).toEqual({ ...right, outcome: "missing" });
    expect(right).toMatchObject({ act: "take-thing", placeId: "shed", outcome: "taken" });
    const until = lives.map((life) =>
      life.decisions.findIndex(({ selectedAction }) => selectedAction.kind === "take-thing"),
    );
    expect(until[0]).toBe(until[1]);
    expect(lives.map((life) => life.where().containment!.containerId)).toEqual(["porch", seeker]);
  });

  it("does not take what a visitor carries or the world fixes in place", async () => {
    for (const [outOfReach, outcome] of [
      [{ carried: [thing], fixed: [] }, "missing"],
      [{ carried: [], fixed: [thing] }, "refused"],
    ] as const) {
      const life = new Life(await village({ want: "take" }, "shed"), outOfReach);
      life.tell("shed").live(12);
      expect(life.acts().map(({ payload }) => payload.outcome)).toEqual([outcome]);
      expect(life.where().containment!.containerId).toBe("shed");
    }
  });

  it("takes an amount of a declared kind whole, and leaves food and a group that acts", async () => {
    const outcome = async (change: Partial<WorldEntity>) => {
      const { state } = await village({ want: "take" }, "shed");
      const entities = state.entities.map((entity) =>
        entity.objectId === thing ? { ...entity, ...change } : entity,
      );
      const actor = {
        ...entities.find(({ objectId }) => objectId === seeker)!,
        selectedAction: {
          kind: "take-thing" as const,
          targetObjectId: "shed" as never,
          thingId: thing as never,
          beliefRef: "learned:belief:told@1",
        },
      };
      const payload = beliefActAt({ ...state, entities }, actor, "plan", undefined, {});
      const after = applyBeliefAct(entities, payload).find(({ objectId }) => objectId === thing)!;
      return [payload.outcome, after.containment!.containerId, after.resource?.quantity];
    };
    const logs = { resource: { kind: "log", quantity: 20 } };
    const { needs } = (await village({ want: "take" })).state.entities.find(
      ({ objectId }) => objectId === teller,
    )!;
    expect(await outcome(logs)).toEqual(["taken", seeker, 20]);
    expect(await outcome({ resource: { kind: "food", quantity: 20 } })).toEqual([
      "refused",
      "shed",
      20,
    ]);
    expect(await outcome({ ...logs, needs: needs! })).toEqual(["refused", "shed", 20]);
  });

  it("puts what it took where it is wanted, and leaves it there", async () => {
    const life = new Life(await village({ want: "put", placeId: "crossing" }, "shed"));
    const holds = life.world.state.entities.map((entity) =>
      entity.objectId === "crossing"
        ? { ...entity, containment: { kind: "object" as const, capacity: 1 } }
        : entity,
    );
    life.world = { ...life.world, state: { ...life.world.state, entities: holds } };
    life.tell("shed").live(20);
    expect(life.acts().map(({ payload }) => [payload.act, payload.outcome])).toEqual([
      ["take-thing", "taken"],
      ["put-thing", "put"],
    ]);
    expect(life.where()).toMatchObject({
      containment: { containerId: "crossing" },
      pose: { coordinates: [0n, 0n] },
    });
  });

  it("does nothing about a thing it was never told of, though the world wants it done", async () => {
    for (const want of ["look", "take"] as const) {
      const life = new Life(await village({ want }, "shed")).live(12);
      expect(life.acts()).toEqual([]);
      expect(life.decisions.length).toBeGreaterThan(0);
      expect(
        life.decisions.flatMap(({ candidates }) => candidates.filter((c) => c.action.thingId)),
      ).toEqual([]);
    }
  });

  it("weighs a place in another room, and arrives between two decisions, on a live world too", async () => {
    const told = new Life(await village({ want: "take" })).tell(CHEST).live(2);
    expect(told.decisions.flatMap(({ candidates }) => candidates)).toContainEqual(
      expect.objectContaining({
        action: expect.objectContaining({ targetObjectId: CHEST }),
        excludedReason: "outside-current-space-or-frame",
      }),
    );
    const between = new Life(await village({ want: "take" }, "bag", { at: ["2050", "0"] }));
    // Food far away is no part of an arrival nobody decides at (`agreesLive`).
    const { state } = between.world;
    const food = {
      ...state.entities.find(({ objectId }) => objectId === FAR)!,
      objectId: FAR_FOOD as ObjectId,
      resource: { kind: "food" as const, quantity: 1 },
    };
    between.world = {
      ...between.world,
      state: createWorldState({ ...state, entities: [...state.entities, food] }),
    };
    between.tell("bag").live(3, 250n);
    expect(between.acts().map(({ payload }) => payload.outcome)).toEqual(["taken"]);
    expect(between.undecided).toContain("belief.acted");
  });

  it("goes to a bag only while it sees it standing there, never to where it was carried", async () => {
    const seen = new Life(await village({ want: "take" }, "bag", { at: ["2000", "0"] }));
    seen.tell("bag").live(12);
    expect(seen.acts().map(({ payload }) => [payload.placeId, payload.outcome])).toEqual([
      ["bag", "taken"],
    ]);
    for (const bag of [
      { at: ["0", "4000"], in: "porch" },
      { at: ["4000", "0"] },
      { at: ["2000", "0"], in: teller },
    ] as const) {
      const life = new Life(await village({ want: "take" }, "bag", bag)).tell("bag").live(12);
      expect(life.held()).toHaveLength(1);
      expect(life.acts()).toEqual([]);
      expect(life.where(seeker).pose.coordinates).toEqual([0n, 0n]);
    }
  });

  it("takes nothing from, and puts nothing in, a bag carried off while it walked there", async () => {
    const outcome = async (kind: "take-thing" | "put-thing", bagIn?: string) => {
      const bag = { at: ["2000", "0"], ...(bagIn === undefined ? {} : { in: bagIn }) } as const;
      const { state } = await village({ want: "take" }, "bag", bag);
      const entities = state.entities.map((entity) =>
        entity.objectId === thing && kind === "put-thing"
          ? { ...entity, containment: { ...entity.containment!, containerId: seeker as never } }
          : entity,
      );
      const actor = {
        ...entities.find(({ objectId }) => objectId === seeker)!,
        selectedAction: {
          kind,
          targetObjectId: "bag" as never,
          thingId: thing as never,
          beliefRef: "learned:belief:told@1",
        },
      };
      return beliefActAt({ ...state, entities }, actor, "plan", undefined, {}).outcome;
    };
    expect([await outcome("take-thing"), await outcome("put-thing")]).toEqual(["taken", "put"]);
    for (const carriedTo of [teller, "shed"]) {
      expect(await outcome("take-thing", carriedTo)).toBe("missing");
      expect(await outcome("put-thing", carriedTo)).toBe("refused");
    }
  });

  it("gives up a walk to a bag that someone takes to another room, and the world goes on", async () => {
    const life = new Life(await village({ want: "take" }, "bag", { at: ["2000", "0"] }));
    life.tell("bag");
    while (life.where(seeker).movement?.status !== "active") life.live(0.1, 100n);
    expect(life.where(seeker)).toMatchObject({
      movement: { status: "active" },
      selectedAction: { kind: "take-thing", targetObjectId: "bag" },
    });
    life.carryOff();
    expect(life.where(seeker).movement?.status).toBe("interrupted");
    expect(life.where(seeker).selectedAction).toBeUndefined();
    life.live(12);
    expect(life.acts()).toEqual([]);
    expect([teller, "bag", thing].map((id) => life.where(id).spaceId)).toEqual([
      "yard",
      "yard",
      "yard",
    ]);
    expect(life.where().containment?.containerId).toBe("bag");
    expect(replayWorldEvents(life.leftFrom!, life.sinceLeft())).toEqual(life.world.state);
  });

  it("learns nothing from a telling it only half caught", async () => {
    const life = new Life(await village({ want: "look" }), undefined, {
      ...perception,
      policy: { ...perception.policy, access: [{ observerId: seeker, effect: "reduce" }] },
    });
    life.tell("shed").live(12);
    expect(life.episodes.map(({ payload }) => payload.participants)).toContainEqual([]);
    expect(life.revisions).toEqual([]);
    expect(life.acts()).toEqual([]);
  });

  it("does a deed when it takes what is another's, and the owner who sees it knows who has it", async () => {
    const modalities = ["sight", "social"].map((modality) => ({ modality, range: 5000 }));
    const life = new Life(await village({ want: "take" }, "shed"), undefined, {
      ...perception,
      modalities: { "belief.acted": "sight" },
      policy: { ...perception.policy, modalities },
      ownership: {
        schemaVersion: 1,
        belongings: [
          {
            objectId: thing as ObjectId,
            owner: { kind: "character", objectId: teller as ObjectId },
          },
        ],
      },
    });
    const held = life.tell("shed").live(12).held();
    const owners = held.filter(({ provenance }) => provenance.ownerActorId === teller);
    expect(owners.map(({ proposition }) => proposition.relation)).toEqual(["took", "is-at"]);
    expect(owners[0]!.deed).toMatchObject({ thingId: thing, doer: { personId: seeker } });
    expect(held.filter(({ deed }) => deed)).toHaveLength(1);
    const { whereabouts } = learnedCognition(teller, held, [], DEFAULT_BELIEF_POLICY);
    expect(whereabouts).toMatchObject([{ thingId: thing, placeId: seeker }]);
  });

  it("does not say in the public trace how sure it was", async () => {
    const life = new Life(await village({ want: "look" })).tell("shed").live(3);
    const { confidence } = life.revisions[0]!.payload;
    expect(confidence).toBeLessThan(10000);
    const candidate = life.decisions
      .flatMap(({ candidates }) => candidates)
      .find(({ action }) => action.kind === "look-for")!;
    expect(candidate.features).not.toHaveProperty("expectation");
    // The want's weight at full, less two seconds' walk at the travel weight.
    expect(candidate.score).toBe(10000n * 10000n - 2000n * 100n * 10n);
  });

  it("replays exactly, with no model anywhere", async () => {
    const run = async () => new Life(await village({ want: "take" }, "shed")).tell("shed").live(12);
    const [first, second] = [await run(), await run()];
    expect(second.events).toEqual(first.events);
    expect(second.revisions).toEqual(first.revisions);
    expect(replayWorldEvents(first.start, first.events as readonly WorldEvent[])).toEqual(
      first.world.state,
    );
  });

  it("lets a dead holder's thing lie where they died, and the world goes on", async () => {
    const sample = lifecycleSample(SURE_SPEC);
    const holder = sample.initialState.entities[0];
    holder.containment = { kind: "object", capacity: 1 };
    sample.initialState.entities.push({
      objectId: "z-lantern",
      archetypeId: holder.archetypeId,
      pose: { ...holder.pose, coordinates: ["9000", "9000"] },
      spaceId: holder.spaceId,
      containment: { kind: "object", capacity: 1, containerId: holder.objectId },
    });
    sample.initialState.entities.push({
      objectId: FAR,
      archetypeId: holder.archetypeId,
      pose: holder.pose,
      spaceId: "attic",
    });
    const { world, events, calls } = lifeChain(await lifeWorldFromSample(sample), "death", 13000n);
    for (const { input, outcome } of calls) agreesLive(input, outcome);
    // A step of the death alone, with nobody's decision due to bring their room.
    const { simulationTime: at } = events.find((event) => event.type === "lifecycle.died")!;
    const eve = lifeChain(await lifeWorldFromSample(sample), "eve", at - 1n);
    const schedules = eve.world.schedules.map((item) => ({
      ...item,
      dueAt: (at + 1000n) as SimTimeMs,
    }));
    const last = lifeChain({ ...eve.world, schedules }, "the-death", at);
    expect(last.events.some((event) => event.type === "lifecycle.died")).toBe(true);
    for (const { input, outcome } of last.calls) agreesLive(input, outcome);
    expect(events.some((event) => event.type === "lifecycle.died")).toBe(true);
    const [dead, lantern] = [holder.objectId, "z-lantern"].map((id) =>
      world.state.entities.find((entity) => entity.objectId === id),
    );
    expect(lantern!.containment).toEqual({ kind: "object", capacity: 1 });
    expect(lantern!.pose).toEqual(dead!.pose);

    // Each event of the life reduces without a walk over the world's things, once they are indexed.
    const { state: born } = calls[0]!.input.partition;
    const loose = born.entities.find(({ objectId }) => objectId === FAR)!;
    const more = Array.from({ length: 500 }, (_, index) => ({
      ...loose,
      objectId: `zz-${index}` as ObjectId,
    }));
    let state = createWorldState({ ...born, entities: [...born.entities, ...more] });
    const walked = events.map((event) => {
      const walks = listWalks(500, () => {
        state = reduceWorldEvent(state, event as WorldEvent);
      });
      return [event.type, walks] as const;
    });
    expect(walked[0]![1]).not.toEqual([]);
    // The first birth in a full world files who names the dead; nothing else looks at everything.
    const later = walked.slice(1).filter(([type]) => type !== "lifecycle.born");
    expect(later.map(([type]) => type)).toContain("lifecycle.died");
    expect(later.filter(([, walks]) => walks.length > 0)).toEqual([]);
    const births = walked.filter(([type]) => type === "lifecycle.born");
    expect(births.flatMap(([, walks]) => walks).length).toBeLessThanOrEqual(1);
  });
});
