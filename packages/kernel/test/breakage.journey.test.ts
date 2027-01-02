// test-tier: 0
// test-seconds: 3
// test-claim: A visitor breaks and mends live things, including a made one, and cannot
//   collapse another's structure without consent. Witnesses see or hear what falls.

import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  applyGameFact,
  changeAmounts,
  createWorldState,
  findEntity,
  ownerOf,
  tendedClaims,
  WORLD_MAX_THINGS,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { perceptionPolicyOf } from "../src/cognition/perceptions.js";
import {
  type DamageAct,
  decideDamage,
  mendingMaterials,
  perceiveDamage,
} from "../src/visitor/damage.js";
import { withDamage } from "../src/visitor/damage-matter.js";
import { decideVisitorOwning } from "../src/visitor/families/owning.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { visitorFact } from "../src/visitor/loads.js";
import type { InstalledMap, MobilityState } from "../src/visitor/possessions.js";
import { initialWorldElements } from "../src/world/elements.js";
import { checkWorldInvariants, executeWorldKernel } from "../src/world.js";
import {
  climber,
  movementInput,
  mover,
  spatialFixture,
  startPayload,
  toAnchor,
} from "./spatial.scenario.js";

const id = (s: string) => s as ObjectId;
const personaId = "ann" as WorldPersonaId;
const visitor = {
  personaId,
  spaceId: "zone" as SpaceId,
  roles: [],
  senses: emptyVisitorSenses,
  presentPersonas: [personaId],
};
const holder = { kind: "persona", personaId } as const;
const owner = { kind: "persona", personaId: "bo" as WorldPersonaId } as const;
const post = id("post");
const hammer = id("hammer");
const chair = id("chair");
const cup = id("cup");
const floor = id("floor");
const description = (id: string) => ({ id, name: id, description: id });
const policy: InstalledMap = {
  entrySpaceId: "zone",
  spaces: [{ ...description("zone"), exits: [] }],
  spaceDefinitions: [{ id: "zone", version: 1, parent: null }],
  entities: [post, hammer, chair, floor].map(description),
  consent: true,
  mobility: {
    bindings: [
      {
        scopeType: "world",
        scopeId: "world",
        policyId: "carry",
        policyVersion: "1",
        rules: { pickup: "allow", moveWithinSpace: "allow", drop: "allow" },
      },
    ],
    archetypes: [{ id: "fixture.object", mobility: "world" }],
    acceptsGifts: [],
  },
  facts: [
    ...[post, chair, hammer, floor].flatMap((subject) => [
      { subject, fact: "mass", value: subject === hammer ? 3000 : 5000 },
      { subject, fact: "material", value: subject === hammer ? "iron" : "wood" },
    ]),
    { subject: "visitor", fact: "mends", value: ["wood"] },
  ],
};
const structure = [
  { id: post, part: "post", restsOn: [], joinedTo: [], bears: 5000 },
  { id: floor, part: "floor", restsOn: [post], joinedTo: [], bears: 0 },
] as const;
const loose = { containment: { kind: "object", capacity: 1 } } as const;
const hit = (targetId: ObjectId) => ({ kind: "hit", toolId: hammer, targetId }) as const;
const decide = (before: MobilityState, act: DamageAct, event: string) =>
  decideDamage(withDamage(policy, before.state), before, visitor, act, event as EventId);

const senses = perceptionPolicyOf([
  {
    id: "rooms",
    version: 1,
    value: {
      type: "clockgrove.visitor-policy",
      schemaVersion: 1,
      spaces: [
        { id: "zone", exits: [{ to: "hall" }] },
        { id: "hall", exits: [{ to: "outside" }] },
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

it("keeps written names in a refused mend and in the pieces left by a blow", async () => {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(chair, [0n, 0n], { ...loose, damage: { cause: "first" as EventId, step: "cracked" } }),
    mover(post, [0n, 0n], loose),
  ]);
  const map = {
    ...policy,
    entities: [
      description(hammer),
      { ...description(chair), name: "Oak Seat", article: "yon" },
      { ...description(post), name: "RedIron", proper: true as const },
    ],
    facts: policy.facts!.map((fact) =>
      fact.subject === post && fact.fact === "material" ? { ...fact, value: "iron" } : fact,
    ),
  };
  const live = { state: partition.state, possessions: [{ objectId: hammer, holder }] };
  const attempt = (act: DamageAct) => decideDamage(map, live, visitor, act, "second" as EventId);
  expect(
    attempt({ kind: "mend", targetId: chair, materialId: post, toolId: hammer }),
  ).toMatchObject({
    code: "wrong-material",
    reason: "RedIron is not the right material to mend yon Oak Seat.",
  });
  const result = attempt(hit(chair));
  if (!result.ok) throw new Error(result.reason);
  expect(result.effects.pieces.map((part) => part.damage?.piece?.description)).toEqual([
    "A board from yon Oak Seat.",
    "A board from yon Oak Seat.",
    "A heap of splinters from yon Oak Seat.",
  ]);
});

it("breaks only at the blow, mends with a piece and settles an authorised fall in sight and earshot", async () => {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(chair, [0n, 0n], loose),
    mover(post, [3n, 0n], loose),
    mover(floor, [8n, 0n], loose),
    mover("stock", [0n, 0n], { resource: { kind: "clay", quantity: 1 } }),
    mover("witness", [0n, 0n]),
    { ...climber("listener"), spaceId: "hall" as SpaceId },
    mover("distant", [0n, 0n], { spaceId: "outside" as SpaceId }),
  ]);
  const made = changeAmounts(partition.state, {
    type: "amount.made",
    payload: {
      actorId: personaId,
      recipeId: "firing",
      times: 1,
      used: [{ objectId: id("stock"), kind: "clay", quantity: 1 }],
      made: {
        objectId: cup,
        kind: "cup",
        quantity: 1,
        archetypeId: "fixture.object@1",
        physics: { mass: 500, material: "clay", movable: true, breakable: true, shape: "box" },
      },
    },
  });
  const owned = (state: WorldState, allow: boolean) =>
    createWorldState({
      ...state,
      structure,
      entities: state.entities.map((t) =>
        t.objectId === floor
          ? {
              ...t,
              ownership: {
                owner,
                by: "claim",
                since: state.simulationTime,
                ...(allow && { allows: [holder] }),
              },
            }
          : t,
      ),
    });
  let live: MobilityState = {
    state: owned(made, false),
    possessions: [{ objectId: hammer, holder }],
  };
  const apply = (act: DamageAct, event: string) => {
    const result = decide(live, act, event);
    if (!result.ok) throw new Error(result.reason);
    live = { state: createWorldState(result.state), possessions: result.possessions };
    return result.changes;
  };
  expect(live.state.entities).toHaveLength(9);
  expect(apply(hit(chair), "first")).toMatchObject([
    { how: "blow", from: "whole", to: "cracked", cause: "first", personaId },
  ]);
  expect(live.state.entities).toHaveLength(9);
  const worn = decide(
    {
      ...live,
      state: createWorldState({
        ...live.state,
        entities: live.state.entities.map((t) =>
          t.objectId === hammer ? { ...t, damage: { uses: 19, cause: "prior" } } : t,
        ),
      }),
    },
    hit(chair),
    "wear",
  );
  expect(worn).toMatchObject({
    ok: true,
    changes: [
      { to: "broken" },
      { how: "wear", objectId: hammer, from: "whole", to: "marked", cause: "wear" },
    ],
  });
  const beforeBreak = live.state;
  const broken = apply(hit(chair), "second")[0]!;
  const afterBreak = live.state;
  expect(broken.pieces).toEqual(["chair.piece-1", "chair.piece-2", "chair.heap"]);
  expect(broken.pieces?.map((key) => findEntity(live.state.entities, key)?.physics?.mass)).toEqual([
    2000, 2000, 1000,
  ]);
  expect(findEntity(live.state.entities, chair)).toBeUndefined();
  expect(apply(hit(cup), "made")[0]?.pieces).toEqual([
    "cup.piece-1",
    "cup.piece-2",
    "cup.piece-3",
    "cup.heap",
  ]);
  expect(findEntity(live.state.entities, "cup.piece-1")?.resource).toBeUndefined();
  apply(hit(post), "crack");
  expect(decide(live, hit(post), "break-post")).toMatchObject({ ok: false, code: "not-yours" });
  expect(
    decide({ ...live, state: owned(live.state, true) }, hit(post), "break-post"),
  ).toMatchObject({
    ok: true,
    changes: [
      { objectId: post, to: "broken" },
      { objectId: floor, to: "fallen", by: post, cause: "break-post" },
    ],
  });
  apply(
    { kind: "mend", targetId: post, materialId: id("chair.piece-1"), toolId: hammer },
    "repair",
  );
  expect(findEntity(live.state.entities, "chair.piece-1")).toBeUndefined();
  const after = withDamage(policy, live.state);
  expect(visitorFact(after, post, "mass")).toBe(7000);
  expect(visitorFact(after, post, "condition")).toBe("mended");
  expect(findEntity(live.state.entities, hammer)?.damage).toMatchObject({
    uses: 5,
    cause: "repair",
  });
  const take = { kind: "pickup", objectId: post } as const;
  expect(decide(live, take, "forbidden")).toMatchObject({ ok: false, code: "not-yours" });
  expect(findEntity(live.state.entities, floor)?.damage).toBeUndefined();
  live = { ...live, state: owned(live.state, true) };
  expect(
    decide(live, { kind: "pickup", objectId: id("chair.piece-2") }, "carry-piece"),
  ).toMatchObject({ ok: true, possessions: [{ objectId: hammer }, { objectId: "chair.piece-2" }] });
  const occupied = createWorldState({
    ...live.state,
    entities: live.state.entities.map((t) =>
      t.objectId === "witness"
        ? {
            ...t,
            conversationMode: "cognitive" as const,
            containment: { ...loose.containment, containerId: floor },
          }
        : t,
    ),
  });
  expect(decide({ ...live, state: occupied }, take, "unsafe")).toMatchObject({
    ok: false,
    code: "no-harm",
  });
  const beforeFall = live.state;
  const fall = apply(take, "take")[0]!;
  const afterFall = live.state;
  expect(fall).toMatchObject({
    objectId: floor,
    how: "collapse",
    from: "standing",
    to: "fallen",
    cause: "take",
  });
  expect(findEntity(live.state.entities, floor)).toMatchObject({
    damage: { fallen: "take" },
    pose: { coordinates: [3n, 0n] },
  });
  expect(apply({ kind: "drop", objectId: post }, "down")).toEqual([]);
  for (const [change, before, after] of [
    [broken, beforeBreak, afterBreak],
    [fall, beforeFall, afterFall],
  ] as const) {
    const perceptions = perceiveDamage(before, after, policy, senses, change, {
      eventId: change.cause,
      commandId: "command",
      type: change === fall ? "visitor.mobility" : "visitor.use",
    });
    expect(
      perceptions.map((p) => p.draft).filter((d) => d.type === "PerceptionRecorded"),
    ).toMatchObject([
      { actorId: "listener", payload: { modality: "sound", detailLevel: "reduced" } },
      { actorId: "witness", payload: { modality: "sight", detailLevel: "full" } },
    ]);
  }
});

it("counts only whole things until the pieces need room", async () => {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(chair, [0n, 0n], loose),
  ]);
  const state = createWorldState({
    ...partition.state,
    entities: [
      ...partition.state.entities,
      ...Array.from({ length: WORLD_MAX_THINGS - 2 }, (_, n) =>
        mover(`whole-${n}`, [0n, 0n], {
          physics: { movable: true, mass: 5000, material: "wood", shape: "box", breakable: true },
        }),
      ),
    ],
  });
  const first = decide({ state, possessions: [{ objectId: hammer, holder }] }, hit(chair), "first");
  if (!first.ok) throw new Error(first.reason);
  expect(first.state.entities.length).toBe(12800);
  const room = createWorldState({
    ...first.state,
    entities: first.state.entities.filter((t) => !["whole-1", "whole-2"].includes(t.objectId)),
  });
  expect(decide({ ...first, state: room }, hit(chair), "fits")).toMatchObject({ ok: true });
  const reserved = createWorldState({
    ...room,
    lifecycle: {
      households: ["home"],
      entries: [
        {
          objectId: id("whole-0"),
          householdId: "home",
          parentIds: [],
          generation: 0,
          bornAt: 0n,
          stageIndex: 0,
          conceptions: 1,
          lastBirthAt: null,
          death: null,
          gestation: {
            conceivedAt: room.simulationTime,
            dueAt: (room.simulationTime + 1n) as WorldState["simulationTime"],
            coParentId: null,
            childId: id("child"),
            milestoneIndex: 0,
          },
        },
      ],
    },
  });
  expect(decide({ ...first, state: reserved }, hit(chair), "reserved")).toMatchObject({
    ok: false,
    code: "world-full",
  });
  expect(decide(first, hit(chair), "second")).toMatchObject({ ok: false, code: "world-full" });
  expect(findEntity(first.state.entities, chair)?.damage?.step).toBe("cracked");
});

it("lands on the lost post across events and witnesses the fall from both rooms", async () => {
  const fixture = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(chair, [1n, 0n], { ...loose, damage: { cause: "crack", step: "cracked" } }),
    mover(post, [3n, 0n], {
      ...loose,
      damage: { cause: "crack", step: "cracked" },
      ownership: {
        owner,
        by: "claim",
        since: 0n as WorldState["simulationTime"],
        allows: [holder],
      },
    }),
    mover(floor, [8n, 0n], { ...loose, spaceId: "outside" as SpaceId }),
    mover("distant", [8n, 0n], { spaceId: "outside" as SpaceId }),
    mover("witness", [0n, 0n]),
    { ...climber("listener"), spaceId: "hall" as SpaceId },
  ]);
  const { state } = fixture.partition;
  const claims = tendedClaims(
    undefined,
    {
      place: "thing",
      id: post,
      tendedBy: owner.personaId,
      tendedAt: state.simulationTime,
      act: "claim",
    },
    { afterMs: 1000, warnMs: 100, standing: "stays" },
  );
  const start = {
    state: createWorldState({
      ...state,
      claims,
      structure: [
        { ...structure[0], id: chair },
        structure[0],
        { ...structure[1], restsOn: [chair, post] },
      ],
    }),
    possessions: [{ objectId: hammer, holder }],
  };
  const lost = decide(start, hit(post), "lost");
  if (!lost.ok) throw new Error(lost.reason);
  expect(lost.state.claims).toEqual(
    ["post.heap", "post.piece-1", "post.piece-2"].map((id) => ({ ...claims[0], id })),
  );
  const before = createWorldState(lost.state);
  const payload = startPayload("witness", toAnchor("trash-front"));
  const next = movementInput(
    { ...fixture, partition: { ...fixture.partition, state: before } },
    "movement.start",
    payload,
  );
  const outcome = executeWorldKernel(next, { mode: "test" });
  if (!outcome.ok) throw new Error(outcome.error.code);
  expect(
    checkWorldInvariants(
      before,
      outcome.result.state,
      outcome.result.events,
      "movement.start",
      fixture.pack.pack.policy,
      payload,
    ),
  ).toBeUndefined();
  const result = decide({ ...lost, state: before }, hit(chair), "collapse");
  if (!result.ok) throw new Error(result.reason);
  const after = createWorldState(result.state);
  expect(findEntity(after.entities, floor)).toMatchObject({
    spaceId: "zone",
    pose: { coordinates: [3n, 0n] },
  });
  const fall = result.changes.find((c) => c.to === "fallen")!;
  const observed = perceiveDamage(before, after, policy, senses, fall, {
    eventId: "fall",
    commandId: "command",
    type: "visitor.use",
  });
  expect(observed.map((p) => p.draft).filter((d) => d.type === "PerceptionRecorded")).toMatchObject(
    [
      { actorId: "distant", payload: { modality: "sight", detailLevel: "full" } },
      { actorId: "listener", payload: { modality: "sound", detailLevel: "reduced" } },
      { actorId: "witness", payload: { modality: "sight", detailLevel: "full" } },
    ],
  );
  const taken = decide(start, { kind: "pickup", objectId: post }, "take");
  if (!taken.ok) throw new Error(taken.reason);
  const away = createWorldState({
    ...taken.state,
    entities: taken.state.entities.map((t) =>
      t.objectId === post ? { ...t, spaceId: "hall" as SpaceId } : t,
    ),
  });
  const dropped = decide({ ...taken, state: away }, hit(chair), "last");
  if (!dropped.ok) throw new Error(dropped.reason);
  expect(findEntity(dropped.state.entities, floor)).toMatchObject({
    spaceId: "zone",
    pose: { coordinates: [3n, 0n] },
  });
});

it("keeps a declared food holder through breakage and repair attempts", async () => {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(chair, [0n, 0n], { ...loose, damage: { cause: "crack", step: "cracked" } }),
    mover(post, [0n, 0n], {
      ...loose,
      damage: { cause: "crack", step: "cracked" },
      resource: { kind: "food", quantity: 0 },
    }),
  ]);
  const live = {
    state: createWorldState({
      ...partition.state,
      ecology: { perishables: [{ objectId: post, arrivedAt: null }], plants: [] },
    }),
    possessions: [{ objectId: hammer, holder }],
  };
  expect(decide(live, hit(post), "break")).toMatchObject({ ok: false, code: "ecology-bound" });
  expect(
    decide(live, { kind: "mend", targetId: chair, materialId: post, toolId: hammer }, "mend"),
  ).toMatchObject({ ok: false, code: "ecology-bound" });
});

it("keeps a personal claim tendable and side title effective on broken pieces", async () => {
  const {
    partition: { state },
  } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(post, [1n, 0n], {
      ...loose,
      damage: { cause: "crack", step: "cracked" },
      ownership: { owner, by: "claim", since: 0n as WorldState["simulationTime"] },
    }),
  ]);
  const games = applyGameFact(
    undefined,
    {
      action: "game-start",
      gameId: "g",
      game: "game",
      begins: true,
      sides: [
        { id: "a", name: "A", capacity: 1, holds: { things: [post] }, onAbandon: { kind: "hold" } },
      ],
      players: [{ principalId: "p", worldMembershipId: "m", personaId, sideId: "a" }],
    },
    state.simulationTime,
  );
  const lapse = { afterMs: 1000, warnMs: 100, tending: ["keep"] } as const;
  const claims = tendedClaims(
    undefined,
    {
      place: "thing",
      id: post,
      tendedBy: owner.personaId,
      tendedAt: state.simulationTime,
      act: "claim",
    },
    { afterMs: lapse.afterMs, warnMs: lapse.warnMs, standing: "stays" },
  );
  const live = {
    state: createWorldState({ ...state, games, claims }),
    possessions: [{ objectId: hammer, holder }],
  };
  const keep = (who: WorldPersonaId) =>
    decideVisitorOwning(
      { schemaVersion: 1, claims: { standing: "stays", lapse } },
      policy,
      live,
      { ...visitor, personaId: who },
      { kind: "own-keep", objectId: post },
    );
  expect(keep(owner.personaId)).toMatchObject({ ok: true, fact: { action: "own-keep" } });
  expect(keep(personaId)).toMatchObject({ ok: false, code: "not-yours" });
  const broken = decide(live, hit(post), "broken");
  if (!broken.ok) throw new Error(broken.reason);
  const after = createWorldState(broken.state);
  const pieces = after.entities.filter((one) => one.damage?.piece);
  expect(pieces.length).toBeGreaterThan(1);
  for (const { objectId } of pieces) {
    expect(withheldFrom(after, undefined, objectId, owner)?.owner).toEqual({
      kind: "side",
      gameId: "g",
      sideId: "a",
    });
    expect(withheldFrom(after, undefined, objectId, holder)).toBeUndefined();
    expect(ownerOf({ entities: after.entities }, undefined, objectId)?.owner).toEqual(owner);
  }
});

const title = { owner, by: "claim", since: 0n as WorldState["simulationTime"] } as const;
const players = ["ann", "bo"].map((id) => ({
  principalId: id,
  worldMembershipId: id,
  personaId: id,
  playerName: id === "bo" ? "Bo" : "Ann",
  spaceId: "zone",
  placedBy: id,
  turn: 1,
  discoveries: [],
  crossings: [],
})) as unknown as NonNullable<WorldState["visitors"]>;

const repair = { kind: "mend", toolId: hammer, targetId: chair, materialId: post } as const;
const mine = { ...title, owner: holder };
const cracked = { cause: "crack" as EventId, step: "cracked" } as const;

it("suggests another build only for public mending skills", async () => {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(post, [0n, 0n], loose),
    mover(chair, [0n, 0n], { ...loose, damage: cracked }),
  ]);
  const state = createWorldState({ ...partition.state, visitors: players });
  const current = { state, possessions: [{ objectId: hammer, holder }] };
  for (const secret of [false, true]) {
    const map = withDamage(
      {
        ...policy,
        bodies: [{ id: "visitor" }, { id: "maker" }],
        facts: policy.facts!.map((row) =>
          row.fact === "mends"
            ? { ...row, subject: "maker", ...(secret && { secret: true as const }) }
            : row,
        ),
      },
      state,
    );
    const result = decideDamage(map, current, visitor, repair, "repair" as EventId);
    expect(result).toMatchObject({
      ok: false,
      code: "no-know-how",
      reason:
        "You do not know how to mend wood." +
        (secret ? "" : " Someone with a different build could mend it."),
    });
  }
});

it("offers and mends another's chair without changing its owner", async () => {
  for (const ownerOfChair of [
    owner,
    { kind: "character", objectId: id("pat") },
    { kind: "household", householdId: "keepers" },
    { kind: "side", gameId: "g", sideId: "a" },
  ] as const) {
    const tool = mover(hammer, [0n, 0n], { ...loose, ownership: mine });
    const material = mover(post, [0n, 0n], { ...loose, ownership: mine });
    const target = mover(chair, [0n, 0n], {
      ...loose,
      damage: cracked,
      ...(ownerOfChair.kind !== "side" && { ownership: { ...title, owner: ownerOfChair } }),
    });
    const { partition } = await spatialFixture([tool, material, target]);
    const games =
      ownerOfChair.kind === "side"
        ? applyGameFact(
            undefined,
            {
              action: "game-start",
              gameId: "g",
              game: "game",
              begins: true,
              sides: [
                {
                  id: "a",
                  name: "A",
                  capacity: 1,
                  holds: { things: [chair] },
                  onAbandon: { kind: "hold" },
                },
              ],
              players: [
                {
                  principalId: "bo",
                  worldMembershipId: "bo",
                  personaId: owner.personaId,
                  sideId: "a",
                },
              ],
            },
            partition.state.simulationTime,
          )
        : undefined;
    const state = createWorldState({
      ...partition.state,
      visitors: players,
      ...(games && { games }),
    });
    const current = { state, possessions: [{ objectId: hammer, holder }] };
    expect(withheldFrom(state, undefined, chair, holder)?.owner).toEqual(ownerOfChair);
    const offers = mendingMaterials(withDamage(policy, state), current, visitor, tool, target, [
      { entity: material },
    ]);
    expect([...offers].map(({ entity }) => entity.objectId)).toEqual(["post"]);
    const result = decide(current, repair, "repair");
    if (!result.ok) throw new Error(result.reason);
    expect(findEntity(result.state.entities, chair)?.damage).toMatchObject({
      step: "whole",
      mended: true,
    });
    expect(withheldFrom(result.state, undefined, chair, holder)?.owner).toEqual(ownerOfChair);
  }
});

it("requires consent to mend with another's tool or material or bring down their floor", async () => {
  for (const owned of [hammer, post, floor]) {
    const { partition } = await spatialFixture(
      [hammer, post, chair, floor].map((thing) =>
        mover(thing, [0n, 0n], {
          ...loose,
          ownership: thing === owned ? title : mine,
          ...(thing === chair && { damage: cracked }),
        }),
      ),
    );
    const state = createWorldState({ ...partition.state, visitors: players, structure });
    const current = { state, possessions: [{ objectId: hammer, holder }] };
    expect(decide(current, repair, "repair")).toMatchObject({
      ok: false,
      code: "not-yours",
      reason: expect.stringContaining(owned + " belongs to Bo"),
    });
    const yes = decideVisitorOwning(
      undefined,
      policy,
      current,
      { ...visitor, personaId: owner.personaId },
      { kind: "own-allow", objectId: owned, to: personaId },
    );
    if (!yes.ok) throw new Error(yes.reason);
    const result = decide({ ...current, state: yes.state }, repair, "allowed");
    if (!result.ok) throw new Error(result.reason);
    expect(result.changes).toContainEqual(
      expect.objectContaining({ objectId: floor, to: "fallen" }),
    );
  }
});

it("protects a borrowed tool between visible wear steps for a blow, strike and repair", async () => {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], { ...loose, ownership: title }),
    mover(post, [0n, 0n], loose),
    mover(chair, [0n, 0n], { ...loose, damage: { cause: "crack" as EventId, step: "cracked" } }),
  ]);
  const state = createWorldState({ ...partition.state, visitors: players });
  const current = { state, possessions: [{ objectId: hammer, holder }] };
  const actor = { ...visitor, contact: { actor: players[0]!, criticalHealth: 0 } };
  const refused = {
    ok: false,
    code: "not-yours",
    reason:
      "hammer belongs to Bo, who has not said you may. Ask them to use own-allow for you on this thing.",
  };
  expect(decide(current, hit(post), "hit")).toEqual(refused);
  expect(
    decideDamage(
      policy,
      current,
      actor,
      { kind: "strike", toolId: hammer, targetId: owner.personaId },
      "strike" as EventId,
    ),
  ).toEqual(refused);
  expect(
    decide(current, { kind: "mend", toolId: hammer, targetId: chair, materialId: post }, "repair"),
  ).toEqual(refused);
  const yes = decideVisitorOwning(
    undefined,
    policy,
    current,
    { ...visitor, personaId: owner.personaId },
    { kind: "own-allow", objectId: hammer, to: personaId },
  );
  if (!yes.ok) throw new Error(yes.reason);
  const first = decide({ ...current, state: yes.state }, hit(post), "allowed");
  if (!first.ok) throw new Error(first.reason);
  expect(findEntity(first.state.entities, hammer)?.damage).toEqual({ cause: "allowed", uses: 1 });
  expect(first.changes.map((c) => c.how)).toEqual(["blow"]);
});

it("foresees a floor falling only if the other post burns away, without revealing unseen property", async () => {
  const { partition } = await spatialFixture([
    mover(post, [0n, 0n], loose),
    mover(chair, [0n, 0n], loose),
    mover(floor, [0n, 0n], { ...loose, ownership: title }),
  ]);
  const elements = initialWorldElements(
    {
      entities: policy.entities,
      fire: true,
      elementClasses: [{ material: "wood", class: "wood" }],
      facts: [{ subject: chair, fact: "material", value: "wood", status: "confirmed" }],
    },
    0n,
    1000n,
  )!;
  const state = createWorldState({
    ...partition.state,
    visitors: players,
    structure: [
      structure[0],
      { ...structure[0], id: chair },
      { ...structure[1], restsOn: [post, chair] },
    ],
    elements: { ...elements, things: { [chair]: { heat: "burning", wetness: "dry", burnt: 1 } } },
  });
  const take = (state: WorldState) =>
    decide({ state, possessions: [] }, { kind: "pickup", objectId: post }, "take");
  expect(take({ ...state, elements })).toMatchObject({ ok: true, changes: [] });
  expect(take(state)).toMatchObject({
    ok: false,
    code: "not-yours",
    reason:
      "That would bring down floor. floor belongs to Bo, who has not said you may. Ask them to use own-allow for you on this thing.",
  });
  expect(take({ ...state, visitors: players.slice(0, 1) })).toMatchObject({
    reason:
      "That would bring down floor. floor belongs to another player, who has not said you may. Ask them to use own-allow for you on this thing.",
  });
  for (const unseen of [floor, chair]) {
    expect(
      take({
        ...state,
        entities: state.entities.map((t) =>
          t.objectId === unseen ? { ...t, spaceId: "hall" as SpaceId } : t,
        ),
      }),
    ).toMatchObject({
      code: "not-yours",
      reason:
        "Not all of that is yours to do as you like with, and whoever it belongs to has not said you may.",
    });
  }
  const yes = decideVisitorOwning(
    undefined,
    policy,
    { state, possessions: [] },
    { ...visitor, personaId: owner.personaId },
    { kind: "own-allow", objectId: floor, to: personaId },
  );
  if (!yes.ok) throw new Error(yes.reason);
  expect(take(yes.state)).toMatchObject({ ok: true, changes: [] });
});
