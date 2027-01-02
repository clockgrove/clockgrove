// test-tier: 0
// test-seconds: 1
// test-claim: Each lost support settles its own load at exposure, with consent, witnesses, replay and undo.
import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  createWorldState,
  findEntity,
  fixedPoint,
  reduceWorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { perceptionPolicyOf, worldPerceptions } from "../src/cognition/perceptions.js";
import { executeWorldKernel, LiveWorld } from "../src/index.js";
import { visitorsOf } from "../src/visitor/bodies.js";
import { decideVisitorElement } from "../src/visitor/families/elements.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { decideRestore } from "../src/visitor/restore.js";
import { initialWorldElements } from "../src/world/elements.js";
import { advanceInput, environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";
import { movementInput, startPayload } from "./spatial.scenario.js";
import { COMFORT_SPEC } from "./wellbeing.scenario.js";

const description = (id: string) => ({ id, name: id, description: id });
const names = ["base", "post", "deck", "prop", "roof", "lamp", "witness", "distant"];
const facts = names.flatMap((subject) => [
  { subject, fact: "mass", value: 5000, status: "confirmed" },
  {
    subject,
    fact: "material",
    value:
      subject === "base" ? "glass" : subject === "post" || subject === "prop" ? "cloth" : "iron",
    status: "confirmed",
  },
]);
const map = {
  entities: names.map((id) => ({
    ...description(id),
    ...(id === "lamp" && { light: { flame: true, heat: true } }),
  })),
  spaces: [{ ...description("zone"), exits: [] }],
  entrySpaceId: "zone",
  spaceDefinitions: [],
  facts,
  consent: true as const,
};
const part = (id: string, ...restsOn: string[]) => ({
  id,
  part: "post" as const,
  restsOn,
  joinedTo: [],
  bears: 50000,
});
const structure = [
  part("base"),
  part("post", "base"),
  part("deck", "post"),
  part("prop"),
  part("roof", "prop"),
];
async function yard(mode: "fire" | "water" | "storm" | "hold") {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: names.map((name) => [name, null]),
    segments: mode === "storm" ? GOLDEN_SPEC.segments : [[24000, 0, "mild"]],
  });
  const elements = initialWorldElements(
    {
      entities: map.entities,
      fire: true,
      elementClasses: [{ material: "cloth", class: "cloth" }],
      facts: [
        ...facts,
        ...(mode === "water" || mode === "storm"
          ? [{ subject: "zone", fact: "water", value: "deep", status: "confirmed" }]
          : []),
      ],
    },
    0n,
    1000n,
  )!;
  const sheltered = mode === "storm";
  const entities = base.state.entities.map(({ actor: needs, ...thing }, index) => ({
    ...thing,
    ...(sheltered && thing.objectId === "post" && { shelter: { rainProtection: 10000 } }),
    ...(sheltered &&
      thing.objectId === "witness" && {
        actor: needs!,
        locationId: "post" as ObjectId,
        selectedAction: { kind: "seek-shelter" as const, targetObjectId: "post" as ObjectId },
      }),
    pose: {
      ...thing.pose,
      coordinates: [
        fixedPoint(
          BigInt(
            sheltered && thing.objectId === "witness"
              ? base.state.entities.findIndex((t) => t.objectId === "post")
              : index,
          ),
        ),
        fixedPoint(0n),
      ] as const,
    },
    ...(thing.objectId === "distant" && { spaceId: "outside" as SpaceId }),
  }));
  const burning = (by: string) => ({
    heat: "burning" as const,
    wetness: "dry" as const,
    burnt: 1,
    by,
  });
  const state = createWorldState({
    ...base.state,
    entities,
    structure,
    elements:
      mode === "fire"
        ? {
            ...elements,
            things: {
              ...elements.things,
              post: burning("persona:ann"),
              prop: burning("persona:bo"),
            },
          }
        : elements,
  });
  // Keep the shelter choice until after the break at 9 s.
  const schedules = base.schedules
    .filter((item) => sheltered && item.payload.objectId === "witness")
    .map((item) => ({ ...item, dueAt: 12000n as typeof item.dueAt }));
  return { state, schedules, template: { ...base.template, search: { map } } };
}
it("settles each fire after burning, with impacts, local witnesses, replay and live undo", async () => {
  const start = await yard("fire");
  const live = LiveWorld.from(start.state);
  const fingerprint = live.fingerprint;
  const hold = live.hold();
  const input = advanceInput(start, "fires", 1000n);
  const outcome = executeWorldKernel(
    { ...input, partition: { ...input.partition, state: live.current } },
    { mode: "production", live },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  const { events } = outcome.result;
  expect(
    events.flatMap((e) =>
      e.type === "elements.changed"
        ? e.payload.changes.map((c) => c.kind)
        : e.type === "structure.damaged"
          ? [e.payload.change?.to]
          : [],
    ),
  ).toEqual(["burned", "burned", "fallen", "broken", "fallen"]);
  const records = events.flatMap((e) => (e.type === "structure.damaged" ? [e.payload] : []));
  const burned = events.flatMap((e) =>
    e.type === "elements.changed" ? e.payload.changes.filter((c) => c.kind === "burned") : [],
  );
  expect(burned).toMatchObject([
    { objectId: "post", setter: "persona:ann", cause: records[0]!.cause },
    { objectId: "prop", setter: "persona:bo", cause: records[2]!.cause },
  ]);
  expect(
    records.map((r) => [r.loss, r.root, r.setter, r.change?.objectId, r.change?.by, r.change?.on]),
  ).toEqual([
    ["fire", "post", "persona:ann", "deck", "post", "base"],
    ["fire", "post", "persona:ann", "base", "deck", undefined],
    ["fire", "prop", "persona:bo", "roof", "prop", undefined],
  ]);
  expect(findEntity(live.state.entities, "deck")).toMatchObject({
    pose: findEntity(start.state.entities, "base")!.pose,
    damage: { fallen: records[0]!.cause },
  });
  expect(findEntity(live.state.entities, "base")).toBeUndefined();
  expect(findEntity(live.state.entities, "base.piece-1")?.physics?.mass).toBe(2000);
  expect(live.state.elements?.things.post?.ash).toBe(true);
  const replay = LiveWorld.from(start.state);
  for (const event of events) replay.replay(event);
  expect(replay.state).toEqual(live.state);
  expect(events.reduce(reduceWorldEvent, start.state)).toEqual(live.state);
  const senses = perceptionPolicyOf([
    {
      id: "eyes",
      version: 1,
      value: {
        type: "clockgrove.perception-policy",
        schemaVersion: 1,
        actors: ["witness", "distant"],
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
  const seen = worldPerceptions(
    start.state,
    events.map((kernelEvent, i) => ({ kernelEvent, eventId: "event-" + i, commandId: "fires" })),
    senses,
  );
  expect(
    seen.flatMap(({ draft }) =>
      draft.type === "PerceptionRecorded" && draft.payload.sourceEventType === "structure.damaged"
        ? [draft.actorId]
        : [],
    ),
  ).toEqual(["witness", "witness", "witness"]);
  const small = executeWorldKernel(advanceInput(start, "bounded", 1000n, 64, 1), { mode: "test" });
  expect(small.ok).toBe(false);
  hold.undo();
  expect(live.state).toEqual(start.state);
  expect(live.fingerprint).toBe(fingerprint);
});
it("refuses a visible owner's load, allows consent and rechecks it at burnout", async () => {
  const base = await yard("hold");
  const personaId = "ann" as WorldPersonaId;
  const holder = { kind: "persona", personaId } as const;
  const visitors = ["ann", "bo"].map((id) => ({
    principalId: id,
    worldMembershipId: id,
    personaId: id,
    playerName: id === "bo" ? "Bo" : "Ann",
    spaceId: "zone",
    placedBy: id,
    turn: 1,
    discoveries: [],
    crossings: [],
  }));
  const owned = (allow: boolean) =>
    createWorldState({
      ...base.state,
      visitors,
      entities: base.state.entities.map((t) =>
        t.objectId === "lamp"
          ? { ...t, heldBy: holder }
          : t.objectId === "deck"
            ? {
                ...t,
                ownership: {
                  by: "claim",
                  since: 0n,
                  owner: { kind: "persona", personaId: "bo" },
                  ...(allow && { allows: [holder] }),
                },
              }
            : t,
      ),
    } as unknown as WorldState);
  const ignite = (state: WorldState, collapse = false) =>
    decideVisitorElement(
      collapse
        ? {
            ...base.template.pack.pack.policy,
            wellbeing: { schemaVersion: 1, ...COMFORT_SPEC.wellbeing },
          }
        : base.template.pack.pack.policy,
      collapse ? { ...map, playerNeeds: { harmSteps: { collapse: 1700 } } } : map,
      { state, possessions: visitorsOf(state).held() },
      {
        personaId,
        spaceId: "zone" as SpaceId,
        senses: { ...emptyVisitorSenses, burning: ["lamp" as ObjectId] },
      },
      { kind: "hold", objectId: "lamp", targetId: "post" },
    );
  expect(ignite(owned(false))).toMatchObject({
    ok: false,
    code: "not-yours",
    reason: "deck belongs to Bo, who has not said you may. You could ask them first.",
  });
  const braced = owned(false);
  const safe = ignite({
    ...braced,
    structure: structure.map((p) => (p.id === "deck" ? part("deck", "post", "prop") : p)),
  });
  if (!safe.ok) throw new Error(safe.reason);
  const standing = runChain({ ...base, state: safe.state }, "redundant", 2000n).world.state;
  expect(standing.elements?.things.post?.ash).toBe(true);
  expect(findEntity(standing.entities, "deck")?.damage).toBeUndefined();
  const out = owned(false);
  expect(
    ignite({
      ...out,
      visitors: out.visitors!.map((v) =>
        v.personaId === "bo" ? { ...v, spaceId: "outside" as SpaceId } : v,
      ),
    }),
  ).toMatchObject({
    ok: false,
    reason: "deck belongs to another player, who has not said you may. You could ask them first.",
  });
  expect(ignite(owned(true), true)).toMatchObject({
    ok: false,
    code: "no-harm",
    reason: "Everyone present must agree before a player can be hurt.",
  });
  const lit = ignite(owned(true));
  if (!lit.ok) throw new Error(lit.reason);
  const advance = (state: WorldState) => runChain({ ...base, state }, "hold", 2000n).world.state;
  expect(findEntity(advance(lit.state).entities, "deck")?.damage?.fallen).toBeDefined();
  expect(
    advance({ ...owned(false), elements: lit.state.elements! }).elements?.things.post?.heat,
  ).toBe("burning");
});
it.each(["afloat", "displaced"])(
  "water carries a support away (%s) without wearing it out",
  async (mode) => {
    const start = await yard("hold");
    const post = findEntity(start.state.entities, "post")!;
    const elements = initialWorldElements(
      {
        entities: map.entities,
        elementClasses: [{ material: "pine", class: "wood" }],
        facts: facts.map((f) =>
          f.subject === "post" && f.fact === "material" ? { ...f, value: "pine" } : f,
        ),
      },
      0n,
      1000n,
      [
        {
          spaceId: "zone",
          driver: "rise",
          levels: ["Dry", "Shallow", "Deep"],
          deepAt: 2,
          level: 0,
          phase: 0,
          every: 1,
        },
      ],
    )!;
    const state = createWorldState({
      ...start.state,
      elements,
      structure: [
        { ...part("post"), standingAt: { spaceId: post.spaceId, pose: post.pose } },
        part("deck", "post"),
      ],
      entities: start.state.entities.map((t) =>
        t === post && mode === "displaced" ? { ...t, spaceId: "outside" as SpaceId } : t,
      ),
    });
    const run = runChain({ ...start, state }, "moving-water", 2000n);
    expect(
      run.events.flatMap((e) =>
        e.type === "structure.damaged"
          ? [
              [
                e.simulationTime,
                e.payload.loss,
                e.payload.root,
                e.payload.change?.objectId,
                e.payload.change?.to,
              ],
            ]
          : [],
      ),
    ).toEqual([[1000n, "water", "post", "deck", "fallen"]]);
    expect(findEntity(run.world.state.entities, "deck")).toMatchObject({
      spaceId: post.spaceId,
      pose: post.pose,
    });
    expect(findEntity(run.world.state.entities, "post")?.damage).toBeUndefined();
    expect(run.events.reduce(reduceWorldEvent, state)).toEqual(run.world.state);
    expect(
      decideRestore(
        map,
        { state: run.world.state, possessions: [] },
        "ann" as WorldPersonaId,
        "deck" as ObjectId,
        "restore" as EventId,
      ),
    ).toMatchObject({ ok: false, code: "missing-support", supports: ["post"] });
  },
);

it("deep water wears a soaked support through and drops its load", async () => {
  const start = await yard("water");
  const run = runChain(start, "water", 9000n);
  expect(
    run.events.flatMap((e) =>
      e.type === "structure.damaged" && e.payload.root === "post" && e.payload.change
        ? [[e.simulationTime, e.payload.loss, e.payload.change.how, e.payload.change.to]]
        : [],
    ),
  ).toEqual([
    [3000n, "water", "wear", "marked"],
    [6000n, "water", "wear", "cracked"],
    [9000n, "water", "wear", "broken"],
    [9000n, "water", "collapse", "fallen"],
    [9000n, "water", "blow", "broken"],
  ]);
  expect(findEntity(run.world.state.entities, "post")).toBeUndefined();
  expect(run.events.reduce(reduceWorldEvent, start.state)).toEqual(run.world.state);
});

it("records the origin and landing of a collapse in a player's lamplight", async () => {
  const start = await yard("water");
  const spaces = [
    { ...description("zone"), exits: [], dark: true },
    { ...description("outside"), exits: [], lights: ["zone"] },
  ];
  const state = createWorldState({
    ...start.state,
    entities: start.state.entities.map((thing) =>
      thing.objectId === "lamp"
        ? {
            ...thing,
            spaceId: "outside" as SpaceId,
            burning: true as const,
            heldBy: { kind: "persona" as const, personaId: "ann" as WorldPersonaId },
          }
        : thing,
    ),
  });
  const template = { ...start.template, search: { map: { ...map, spaces } } };
  const run = runChain({ ...start, template, state }, "lamplit", 9000n);
  expect(
    run.events.flatMap((event) =>
      event.type === "structure.damaged" && event.payload.change?.to === "fallen"
        ? [event.payload.notice]
        : [],
    ),
  ).toMatchObject([
    { origin: "zone", originLit: true, lit: true },
    { origin: "zone", originLit: true, lit: true },
  ]);
});

it("keeps residents dry until their shelter breaks in rain", async () => {
  const run = runChain(await yard("storm"), "storm", 10000n);
  const resident = findEntity(run.world.state.entities, "witness")!;
  expect(resident.locationId).toBeUndefined();
  expect(resident.actor?.meters.find((m) => m.name === "wetness")?.value).toBe(1500);
  const atBreak = run.events.filter((e) => e.simulationTime === 9000n);
  expect(atBreak[0]).toMatchObject({
    type: "needs.changed",
    payload: {
      objectId: "witness",
      meters: expect.arrayContaining([expect.objectContaining({ name: "wetness", value: 0 })]),
    },
  });
  expect(atBreak[1]?.type).toBe("elements.changed");
});

it("allows shelter and choice cleanup while another object walks", async () => {
  const { world: start } = runChain(await yard("storm"), "before-walk", 8000n);
  const lamp = findEntity(start.state.entities, "lamp")!;
  const outcome = executeWorldKernel(
    movementInput(
      advanceInput(start, "walk", 9000n),
      "movement.start",
      startPayload("lamp", {
        kind: "pose",
        pose: {
          ...lamp.pose,
          coordinates: [fixedPoint(lamp.pose.coordinates[0] + 2000n), fixedPoint(0n)],
        },
      }),
    ),
    { mode: "test" },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  const resident = findEntity(outcome.result.state.entities, "witness")!;
  expect(resident.locationId).toBeUndefined();
  expect(resident.selectedAction).toBeUndefined();
  expect(resident.actor?.meters.find((m) => m.name === "wetness")?.value).toBe(0);
});

it("quenches and wets another player's burning post but refuses an ordinary pour", async () => {
  const base = await yard("fire");
  const personaId = "ann" as WorldPersonaId;
  const visitor = { personaId, spaceId: "zone" as SpaceId, senses: emptyVisitorSenses };
  const water = initialWorldElements(
    {
      entities: map.entities,
      fire: true,
      elementClasses: [{ material: "cloth", class: "cloth" }],
      facts: [
        ...facts,
        ...Object.entries({ capacity: 2, holds: "water", amount: 2 }).map(([fact, value]) => ({
          subject: "lamp",
          fact,
          value,
          status: "confirmed",
        })),
      ],
    },
    0n,
    1000n,
  )!;
  const state = createWorldState({
    ...base.state,
    visitors: ["ann", "bo"].map((id) => ({
      principalId: id,
      worldMembershipId: id,
      personaId: id,
      spaceId: "zone",
      placedBy: id,
      turn: 1,
      discoveries: [],
      crossings: [],
    })),
    entities: base.state.entities.map((t) =>
      t.objectId === "post"
        ? {
            ...t,
            ownership: { owner: { kind: "persona", personaId: "bo" }, by: "claim", since: 0n },
          }
        : t.objectId === "lamp"
          ? { ...t, heldBy: { kind: "persona", personaId } }
          : t,
    ),
    elements: { ...water, things: { ...water.things, post: base.state.elements!.things.post! } },
  } as unknown as WorldState);
  const pour = (state: WorldState) =>
    decideVisitorElement(
      base.template.pack.pack.policy,
      map,
      { state, possessions: visitorsOf(state).held() },
      visitor,
      { kind: "pour", objectId: "lamp", into: "post" },
    );
  const out = pour(state);
  if (!out.ok) throw new Error(out.reason);
  expect(out.state.elements.things.post).toMatchObject({ heat: "charred", wetness: "soaked" });
  expect(
    pour({
      ...out.state,
      elements: {
        ...out.state.elements,
        things: { ...out.state.elements.things, lamp: water.things.lamp! },
      },
    }),
  ).toMatchObject({ ok: false, code: "not-yours" });
});
