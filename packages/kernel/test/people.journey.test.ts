// test-tier: 0
// test-seconds: 0.5
// test-claim: What people know, how tired they are and how many a lift takes are one set of rules for
//   visitors and characters: a use is refused until someone teaches it, work past the limit is refused
//   until world time rests them, and a loom goes up with two people and a ridge beam only with four

import type { ObjectId, SimTimeMs, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  applyWayFact,
  characterHolder,
  createWorldState,
  type Holder,
  handsOnWays,
  openLifts,
  type PersonEventData,
  personaHolder,
  playerWarmth,
  replayWorldEvents,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideLetGo,
  decideLiftAccept,
  decideLiftAsk,
  decideLiftCarried,
  decideTeaching,
  decideVisitorMobility,
  decideVisitorOwning,
  examineThing,
  executeWorldKernel,
  knowHowDenial,
  placeBody,
  recordDiscovery,
  recordFlame,
  sensesOf,
  tiredDenial,
  type VisitorRoles,
  visitorsOf,
  workDone,
} from "../src/index.js";
import { applyVisitorElementFact, decideVisitorElement } from "../src/visitor/families/elements.js";
import { decideLivingSense } from "../src/visitor/families/sensing.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { initialWorldElements } from "../src/world/elements.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";
import { GROUND, movementInput, mover, spatialFixture } from "./spatial.scenario.js";

const HOUR = 3_600_000;
const zone = "zone" as SpaceId;
const [loom, beam] = ["loom", "ridge-beam"] as ObjectId[] as [ObjectId, ObjectId];
const persona = (id: string) => personaHolder(id as WorldPersonaId);
const [ada, bo] = [persona("ada"), persona("bo")];
const [jo, mae] = ["jo", "mae"].map((id) => characterHolder(id as ObjectId)) as [Holder, Holder];

const thing = (id: string) => ({ id, name: id, description: id });
const RULES = {
  carrying: true,
  spaces: [{ ...thing("zone"), exits: [] }],
  spaceDefinitions: [{ id: "zone", version: 1, parent: null }],
  entities: [
    ...["loom", "ridge-beam", "ferry", "rope"].map(thing),
    ...["jo", "mae"].map((id) => ({ ...thing(id), manner: { heeds: ["lift"] } })),
  ],
  facts: [
    { subject: loom, fact: "mass", value: 40_000 },
    { subject: loom, fact: "people", value: 2 },
    { subject: loom, fact: "size", value: "two-person" },
    { subject: beam, fact: "mass", value: 80_000 },
    { subject: beam, fact: "people", value: 4 },
    { subject: beam, fact: "size", value: "two-person" },
  ],
  mobility: {
    archetypes: [{ id: "fixture.object", mobility: "world" }],
    bindings: [
      {
        policyId: "all",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "clockgrove.visitor-world",
        rules: { pickup: "allow", drop: "allow", moveWithinSpace: "allow" },
      },
    ],
  },
  knowHow: [
    {
      id: "ferry-knot",
      name: "tying the ferry knot",
      opens: [{ use: "tie", targetId: "ferry" }],
      knownBy: ["jo"],
    },
  ],
  tiredness: { limit: 2, restMs: HOUR },
};

/** The roles of Ada's and Bo's own memberships: none. */
const MEMBERS: VisitorRoles = { '["ada","ada","ada"]': [], '["bo","bo","bo"]': [] };

/** Four people, a loom and a beam in one room; Jo alone knows the ferry knot. */
async function workshop(more: object = {}, lamp = false) {
  const policy = { ...RULES, ...more } as never;
  const movable = { containment: { kind: "object", capacity: 1 } } as object;
  const talker = { conversationMode: "cognitive" } as object;
  const base = await spatialFixture([
    ...(lamp ? [mover("lamp", [0n, 0n], { ...movable, burning: true, heldBy: ada })] : []),
    mover("jo", [0n, 0n], { ...talker, knowHow: ["ferry-knot"] }),
    mover("loom", [0n, 0n], movable),
    mover("mae", [0n, 0n], talker),
    mover("ridge-beam", [0n, 0n], movable),
  ]);
  let state = createWorldState({
    ...base.partition.state,
    visitors: ["ada", "bo"].map((id) => ({
      personaId: id,
      principalId: id,
      worldMembershipId: id,
      spaceId: zone,
      placedBy: `${id}-joined`,
      turn: 1,
      discoveries: [],
      crossings: [],
    })),
  } as never) as WorldState;
  const { command: sent } = base.input as unknown as { command: { attribution: object } };
  const { attribution } = base;
  let acts = 0;
  type Decided = { ok: boolean; code?: string; events?: readonly PersonEventData[] };
  /** Commits what was decided, and says which events it made or why it was refused. */
  const commit = (decided: Decided) => {
    if (!decided.ok) return decided.code;
    const events = decided.events!.map((event, index) => ({
      ...event,
      ...{ eventId: `act-${++acts}`, simulationTime: state.simulationTime },
      ...{
        schemaVersion: 1,
        eventIndex: Number(state.revision) + index,
        attribution,
        policyVersions: {},
      },
      ...{ worldId: state.worldId, timelineId: state.timelineId, tenantId: state.tenantId },
      partitionId: state.partitionId,
    }));
    state = replayWorldEvents(state, events as never);
    return events.map(({ type }) => type);
  };
  /** Whoever acts, knowing what they found and no more. */
  const at = (person: Holder, spaceId = zone) => ({
    ...{ person, spaceId, roles: [] },
    ...(person.kind !== "persona"
      ? { senses: sensesOf(visitorsOf(state), undefined) }
      : {
          senses: sensesOf(
            visitorsOf(state),
            state.visitors!.find(({ personaId }) => personaId === person.personaId),
          ),
        }),
  });
  return {
    body: state.visitors![0]!,
    ties: (who: Holder) => knowHowDenial(policy, state, who, "tie", "ferry")?.code,
    teach: (by: Holder, to: Holder, spaceId = zone) =>
      commit(decideTeaching(policy, state, at(by, spaceId), "ferry-knot", to)),
    /** Someone new comes to the entry, or whoever is there goes through a way, or finds a thing. */
    visits(id: string, personaId: string, transition: object) {
      const who = { principalId: id, worldMembershipId: id, personaId } as never;
      state = placeBody(state, who, transition as never, `${id}-${++acts}` as never);
    },
    finds(id: string, what: ObjectId) {
      const who = { principalId: id, worldMembershipId: id, personaId: id } as never;
      state = recordDiscovery(state, who, what);
    },
    picksUp: (id: string, objectId: ObjectId) => {
      const visitor = { personaId: id, spaceId: zone, roles: [], presentPersonas: [] } as never;
      const taken = decideVisitorMobility(policy, { state, possessions: [] }, visitor, {
        kind: "pickup",
        objectId,
      });
      return taken.ok || taken.code;
    },
    /** Takes what `by` bears through a way, where the commons stands as `commons` says. */
    carries(
      by: Holder,
      spaceId: string,
      exit: string,
      commons?: object,
      roles?: Record<string, string[]>,
    ) {
      const current = {
        state: { ...state, ...(commons && { commons }) } as never,
        possessions: [],
      };
      const crossing = { spaceId, frameId: GROUND, exit } as never;
      const gone = decideLiftCarried(policy, current, at(by), crossing, roles ?? MEMBERS);
      return gone.ok || gone.code;
    },
    works: (who: Holder) => {
      const tired = tiredDenial(policy, state, who);
      return commit(tired ?? { ok: true, events: workDone(policy, state, who) });
    },
    ask: (by: Holder, what: ObjectId, to: Holder, roles: VisitorRoles = MEMBERS) =>
      commit(decideLiftAsk(policy, { state, possessions: [] }, at(by), what, to, roles)),
    accept: (who: Holder, what: ObjectId, by: Holder, roles: VisitorRoles = MEMBERS) =>
      commit(decideLiftAccept(policy, { state, possessions: [] }, at(who), what, by, roles)),
    /** A character's own act, by the command its rule gives it. */
    character(who: string, type: string, payload: object = {}) {
      const partition = { ...base.partition, state, revision: state.revision };
      const by = { effectiveActorId: who };
      const input = movementInput({ ...base, partition } as never, type, {
        schemaVersion: 1,
        ...payload,
      });
      const command = {
        ...(input.input as { command: object }).command,
        attribution: { ...sent.attribution, ...by },
      };
      const outcome = executeWorldKernel(
        {
          ...input,
          attribution: { ...attribution, ...by },
          commandId: `act-${++acts}`,
          byCharacter: true,
          input: { kind: "command", command },
          people: { policy, possessions: [] },
        } as never,
        { mode: "test" },
      );
      if (!outcome.ok) return outcome.error.path;
      state = outcome.result.state;
      return outcome.result.events.map((event) => event.type);
    },
    steady() {
      state = applyWayFact(state, {
        action: "way-answer",
        support: {
          spaceId: zone,
          exit: "north",
          by: "bo" as WorldPersonaId,
          helper: ada,
          help: "steady",
          agreed: true,
        },
      });
    },
    reserved: () => handsOnWays(state, ada),
    claim(personaId: WorldPersonaId, objectId: ObjectId) {
      const claim = decideVisitorOwning(
        undefined,
        policy,
        { state, possessions: [] },
        {
          personaId,
          spaceId: zone,
          senses: sensesOf(
            visitorsOf(state),
            state.visitors?.find((b) => b.personaId === personaId),
          ),
          presentPersonas: [],
        },
        { kind: "own-claim", objectId },
      );
      if (!claim.ok) throw new Error(claim.reason);
      state = claim.state;
    },
    letGo: (who: Holder) => commit(decideLetGo(state, at(who))),
    lift: () => openLifts(state)[0],
    later(ms: number) {
      const simulationTime = (state.simulationTime + BigInt(ms)) as SimTimeMs;
      state = createWorldState({ ...state, simulationTime });
    },
  };
}

it("uses a light’s flame for ignition, heat for warmth and water sensitivity for rain and pours", async () => {
  const lamp = "lamp" as ObjectId;
  const cup = "cup" as ObjectId;
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [
      [lamp, null],
      [cup, null],
      [loom, null],
    ],
    phases: [["day", 0, "dim"]],
    segments: [[24000, 10000, "mild"]],
  });
  const behavior = base.template.pack.pack.policy;
  const lampOnly = initialWorldElements(
    { entities: [{ id: lamp, waterSensitiveLight: true }] },
    0n,
    behavior.decisionIntervalMs,
  );
  expect(lampOnly?.fuels).toEqual([{ id: lamp, sealed: [], declared: false, unburnable: false }]);
  expect(
    initialWorldElements({ entities: [{ id: lamp }] }, 0n, behavior.decisionIntervalMs),
  ).toBeUndefined();
  const elements = initialWorldElements(
    {
      entities: [lamp, cup, loom].map(thing),
      fire: true,
      facts: [
        { subject: loom, fact: "material", value: "wood", status: "confirmed" },
        ...Object.entries({ capacity: 1, holds: "water", amount: 1 }).map(([fact, value]) => ({
          subject: cup,
          fact,
          value,
          status: "confirmed",
        })),
      ],
    },
    0n,
    behavior.decisionIntervalMs,
  )!;
  const start = createWorldState({
    ...base.state,
    elements,
    entities: base.state.entities.map(({ needs, ...entity }) => ({
      ...entity,
      containment: { kind: "object" as const, capacity: 1 },
      ...(entity.objectId !== loom && { heldBy: ada }),
    })),
  });
  const possessions = [lamp, cup].map((objectId) => ({ objectId, holder: ada }));
  const visitor = { personaId: "ada" as WorldPersonaId, spaceId: zone, senses: emptyVisitorSenses };
  const { body } = await workshop();
  for (const [light, ignites, warms, survives] of [
    [{ flame: false, heat: false }, false, false, true],
    [{ flame: true, heat: true }, true, true, false],
    [{ flame: false, heat: true, waterSensitive: true }, false, true, false],
    [{ flame: true, heat: false, waterSensitive: false }, true, false, true],
  ] as const) {
    const policy = {
      entrySpaceId: zone,
      spaces: [{ ...thing(zone), exits: [] }],
      entities: [{ ...thing(lamp), light }, thing(cup), thing(loom)],
    };
    const sensed = decideLivingSense(policy, { state: start, possessions }, visitor, {
      kind: "light",
      target: lamp,
    });
    if (!sensed.ok) throw new Error(sensed.reason);
    const fact = sensed.facts[0]!;
    if (fact.kind !== "light-changed") throw new Error(fact.kind);
    const state = recordFlame(start, fact.objectId, fact.burning, fact.light);
    expect(playerWarmth(state)(body)).toBe(warms);
    const here = { ...visitor, senses: sensesOf(visitorsOf(state), undefined) };
    const look = examineThing(policy, { state, possessions }, here, lamp);
    expect(look.ok && look.examined.text).toBe(ignites ? "lamp It is burning." : "lamp It is lit.");
    const held = decideVisitorElement(behavior, policy, { state, possessions }, here, {
      kind: "hold",
      objectId: lamp,
      targetId: loom,
    });
    expect(held.ok ? held.state.elements!.things[loom]?.heat : held.code).toBe(
      ignites ? "burning" : "no-effect",
    );
    const poured = decideVisitorElement(behavior, policy, { state, possessions }, here, {
      kind: "pour",
      objectId: cup,
      into: lamp,
    });
    if (!poured.ok) throw new Error(poured.reason);
    expect(applyVisitorElementFact(state, poured.fact)).toEqual(poured.state);
    const on = (state: WorldState) => !!state.entities.find((e) => e.objectId === lamp)?.burning;
    expect(on(poured.state)).toBe(survives);
    expect(poured.state.entities.find((e) => e.objectId === lamp)?.light).toEqual(
      survives ? light : undefined,
    );
    const rain = runChain({ ...base, state, schedules: [] }, "rain", 1000n);
    expect(on(rain.world.state)).toBe(survives);
    expect(replayWorldEvents(state, rain.events)).toEqual(rain.world.state);
  }
});

it("shared light from Ada’s lamp lets Jo show Bo the ferry knot", async () => {
  const lesson = {
    spaces: [{ ...thing("zone"), exits: [], dark: true }],
    entities: [...RULES.entities, { ...thing("lamp"), light: { flame: true, heat: true } }],
    knowHow: RULES.knowHow.map((skill) => ({ ...skill, teaching: "shown" })),
  };
  const teach = { knowHow: "ferry-knot", toId: "bo" };
  const dark = await workshop(lesson);
  dark.character("jo", "character.teach", teach);
  expect(dark.ties(bo)).toBe("know-how");
  const lit = await workshop(lesson, true);
  expect(lit.character("jo", "character.teach", teach)).toEqual(["person.learned"]);
  expect(lit.ties(bo)).toBeUndefined();
});

it("refuses a use until it is taught, by a character or a visitor alike", async () => {
  const { ties, teach, character } = await workshop();
  expect([ada, bo, jo, mae].map(ties)).toEqual(["know-how", "know-how", undefined, "know-how"]);
  expect(teach(ada, bo)).toBe("not-known");
  expect(character("jo", "character.teach", { knowHow: "ferry-knot", toId: "ada" })).toEqual([
    "person.learned",
  ]);
  expect(ties(ada)).toBeUndefined();
  expect(teach(ada, jo)).toBe("already-known");
  expect([teach(ada, bo), teach(bo, mae)]).toEqual([["person.learned"], ["person.learned"]]);
  expect([ada, bo, jo, mae].map(ties)).toEqual(Array(4).fill(undefined));
});

it("refuses tired work, and a lift, until world time has rested them", async () => {
  const { works, ask, later } = await workshop();
  for (const who of [ada, jo]) {
    expect([works(who), works(who)]).toEqual([["person.worked"], ["person.worked"]]);
    // Asking again and again rests nobody.
    expect(Array.from({ length: 5 }, () => works(who))).toEqual(Array(5).fill("tired"));
  }
  expect([ask(ada, loom, bo), ask(bo, loom, jo)]).toEqual(["tired", "declined"]);
  later(HOUR - 1);
  expect(works(ada)).toBe("tired");
  later(1);
  expect([works(ada), works(ada)]).toEqual([["person.worked"], "tired"]);
});

it("lifts a loom with two and a ridge beam with four, whoever asks", async () => {
  const pair = await workshop();
  expect(pair.ask(ada, loom, bo)).toEqual(["lift.asked"]);
  expect(pair.lift()).toMatchObject({ people: 2, up: false });
  expect(pair.accept(mae, loom, ada)).toBe("not-asked");
  expect(pair.accept(bo, loom, ada)).toEqual([
    "lift.answered",
    "lift.raised",
    "person.worked",
    "person.worked",
  ]);
  expect(pair.lift()).toMatchObject({ bearers: [ada, bo], up: true });

  const four = await workshop();
  // A character asks, and another agrees at once: two are not enough.
  expect(four.character("jo", "character.lift", { objectId: beam, personId: "mae" })).toEqual([
    "lift.asked",
    "lift.answered",
  ]);
  expect(four.lift()).toMatchObject({ people: 4, bearers: [jo, mae], up: false });
  expect([four.ask(jo, beam, ada), four.ask(mae, beam, bo)]).toEqual([
    ["lift.asked"],
    ["lift.asked"],
  ]);
  expect(four.accept(ada, beam, jo)).toEqual(["lift.answered"]);
  expect(four.lift()).toMatchObject({ up: false });
  expect(four.accept(bo, beam, mae)).toEqual([
    "lift.answered",
    "lift.raised",
    ...Array(4).fill("person.worked"),
  ]);
  expect(four.lift()).toMatchObject({ bearers: [jo, mae, ada, bo], up: true });
  expect(four.character("mae", "character.let-go")).toEqual(["lift.set-down"]);
  expect(four.lift()).toBeUndefined();
});

const annex = "annex" as SpaceId;
const north = { kind: "moved", fromSpaceId: zone, exit: "north", spaceId: annex };

it("keeps a steady hand until the last body of the helper leaves", async () => {
  const world = await workshop();
  world.visits("twin", "ada", { kind: "joined", spaceId: zone });
  world.steady();
  world.visits("ada", "ada", north);
  expect(world.reserved()).toBe(1);
  world.visits("twin", "ada", north);
  expect(world.reserved()).toBe(0);
});

it("judges a visitor who shares a persona by the room they act in, and by what the persona knows", async () => {
  const { visits, teach, works, ties, ask, accept, lift } = await workshop();
  expect([teach(jo, ada), works(ada), works(ada)]).toHaveLength(3);
  // Someone new in Ada's persona goes to the annex last: they know and are as tired as she is.
  visits("twin", "ada", { kind: "joined", spaceId: zone });
  expect([ties(ada), works(ada)]).toEqual([undefined, "tired"]);
  visits("twin", "ada", north);
  expect(teach(ada, bo, annex)).toBe("not-present");
  expect(teach(ada, bo)).toEqual(["person.learned"]);
  // What Bo lifts is his while his own twin comes and goes elsewhere.
  visits("bo-twin", "bo", { kind: "joined", spaceId: zone });
  visits("bo-twin", "bo", north);
  expect([ask(bo, loom, jo), accept(bo, loom, jo)]).toEqual([
    ["lift.asked", "lift.answered", "lift.raised", "person.worked", "person.worked"],
    "not-asked",
  ]);
  visits("bo-twin", "bo", { kind: "left", spaceId: annex });
  expect(lift()).toMatchObject({ up: true });
});

it("asks as many as the thing says in a world that weighs nothing", async () => {
  const { picksUp } = await workshop({ carrying: undefined });
  expect([picksUp("ada", beam), picksUp("ada", loom)]).toEqual(["too-much", "too-much"]);
});

it("lifts a hidden thing with whoever found it, and with a character they show it to", async () => {
  const entities = RULES.entities.map((one) =>
    one.id === "loom" ? { ...one, discoverBy: "touch" } : one,
  );
  const { ask, accept, finds, lift } = await workshop({ entities });
  expect(ask(ada, loom, bo)).toBe("unknown-target");
  finds("ada", loom);
  expect(ask(ada, loom, bo)).toEqual(["lift.asked"]);
  expect(accept(bo, loom, ada)).toBe("unknown-target");
  finds("bo", loom);
  expect(accept(bo, loom, ada)).toContain("lift.raised");
  expect(lift()).toMatchObject({ up: true });
  const shown = await workshop({ entities });
  shown.finds("ada", loom);
  expect(shown.ask(ada, loom, jo)).toContain("lift.raised");
});

it("raises nothing by the word of one who left it to a visitor whose role may not lift", async () => {
  const denies = { policyId: "hands-off", policyVersion: "1", scopeType: "role", scopeId: "guest" };
  const bindings = [...RULES.mobility.bindings, { ...denies, rules: { pickup: "deny" } }];
  const mobility = { ...RULES.mobility, bindings };
  const twin = '["twin","twin","ada"]';
  const [guest, member] = [
    { ...MEMBERS, [twin]: ["guest"] },
    { ...MEMBERS, [twin]: ["member"] },
  ];
  /** Ada agrees to a lift and leaves; whoever else has her persona is still in the room. */
  const left = async (agrees: (world: Awaited<ReturnType<typeof workshop>>) => unknown) => {
    const world = await workshop({ mobility });
    world.visits("twin", "ada", { kind: "joined", spaceId: zone });
    agrees(world);
    world.visits("ada", "ada", north);
    return world;
  };
  const two = await left(({ ask }) => expect(ask(ada, loom, bo)).toEqual(["lift.asked"]));
  expect(two.accept(bo, loom, ada, guest)).toBe("not-ready");
  // Nobody vouches for them.
  expect(two.accept(bo, loom, ada)).toBe("not-ready");
  expect(two.lift()).toMatchObject({ up: false });
  expect(two.accept(bo, loom, ada, member)).toContain("lift.raised");

  // Nor when the last to agree is a character that another asks.
  const four = await left(({ ask, accept }) => {
    expect([ask(bo, beam, ada), accept(ada, beam, bo)]).toHaveLength(2);
    expect(ask(bo, beam, jo)).toEqual(["lift.asked", "lift.answered"]);
  });
  expect(four.ask(bo, beam, mae, guest)).toBe("not-ready");
  expect(four.ask(bo, beam, mae, member)).toContain("lift.raised");

  // While Ada is here her own roles do, whatever her twin's are.
  const here = await workshop({ mobility });
  here.visits("twin", "ada", { kind: "joined", spaceId: zone });
  here.ask(ada, loom, bo);
  expect(here.accept(bo, loom, ada, guest)).toContain("lift.raised");
});

it("takes nobody through a way that leads them elsewhere, is shut to them, or that nobody vouches for", async () => {
  const [court, kiln, cellar] = ["annex", "kiln", "zone"];
  const day = { dayLengthMs: 10, closedReason: "Shut.", initial: "never" };
  const never = { id: "never", label: "never", opensAtMs: 0, closesAtMs: 0 };
  const more = {
    entrySpaceId: court,
    spaces: [
      { ...thing(court), exits: [] },
      { ...thing(kiln), exits: [] },
      { ...thing(cellar), exits: [{ name: "market", to: "market" }] },
      { ...thing("market"), exits: [] },
    ],
    spaceDefinitions: [court, kiln, cellar, "market"].map((id) => ({
      id,
      version: 1,
      parent: null,
    })),
    mobility: {
      ...RULES.mobility,
      bindings: RULES.mobility.bindings.map((one) => ({
        ...one,
        rules: { ...one.rules, crossSpace: "allow" },
      })),
    },
    commons: {
      lots: [cellar, kiln],
      settings: [{ kind: "hours", id: "hours", spaceId: "market", options: [never], ...day }],
    },
  };
  const { ask, accept, carries } = await workshop(more);
  expect([ask(ada, loom, bo), accept(bo, loom, ada)]).toHaveLength(2);
  const room = (spaceId: string, fromSpaceId: string, admitted: string[]) => ({
    ...{ spaceId, fromSpaceId, admitted, entry: "invited", exit: "in", returnExit: "back" },
    ...{ name: spaceId, description: spaceId },
  });
  /** The cellar was rebuilt around them, off a kiln that admits only these. */
  const commons = (...admitted: string[]) => ({
    ...{ owners: [], consumed: [], objects: [], settings: [], proposals: [], made: 0, proposed: 0 },
    ...{ cleared: [cellar], rooms: [room(kiln, court, admitted), room(cellar, kiln, [])] },
  });
  expect(carries(ada, kiln, "back", commons("ada", "bo"))).toBe(true);
  expect(carries(ada, kiln, "back", commons("ada"))).toBe("entry-denied");
  expect(carries(bo, court, "back", commons("ada"))).toBe("entry-denied");
  expect(carries(ada, court, "back", commons())).toBe(true);
  expect(carries(ada, court, "back", commons(), {})).toBe("entry-denied");

  // A character leads by its own rule, and the visitor with it is kept out of the closed market.
  const led = await workshop(more);
  expect(led.ask(ada, loom, jo)).toContain("lift.raised");
  expect(led.carries(jo, "market", "market")).toBe("entry-denied");
  const open = { ...more, commons: undefined };
  const free = await workshop(open);
  expect(free.ask(ada, loom, jo)).toContain("lift.raised");
  expect(free.carries(jo, "market", "market")).toBe(true);
});

it("keeps title when a bearer leaves or lets go", async () => {
  for (const leave of [true, false]) {
    const pair = await workshop({ consent: true });
    pair.claim("ada" as WorldPersonaId, loom);
    expect(pair.ask(ada, loom, bo)).toEqual(["lift.asked"]);
    pair.accept(bo, loom, ada);
    expect(pair.lift()?.up).toBe(true);
    if (leave) pair.visits("ada", "ada", { kind: "left", spaceId: zone });
    else expect(pair.letGo(bo)).toEqual(["lift.set-down"]);
    expect(pair.lift()).toBeUndefined();
    expect(pair.picksUp("bo", loom)).toBe("not-yours");
  }
});
