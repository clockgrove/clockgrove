// test-tier: 0
// test-seconds: 0.5
// test-claim: What people know, how tired they are and how many a lift takes are one set of rules for
//   visitors and characters: a use is refused until someone teaches it, work past the limit is refused
//   until world time rests them, and a loom goes up with two people and a ridge beam only with four

import type { ObjectId, SimTimeMs, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  characterHolder,
  createWorldState,
  type Holder,
  openLifts,
  type PersonEventData,
  personaHolder,
  replayWorldEvents,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideLiftAccept,
  decideLiftAsk,
  decideTeaching,
  executeWorldKernel,
  knowHowDenial,
  tiredDenial,
  workDone,
} from "../src/index.js";
import { movementInput, mover, spatialFixture } from "./spatial.scenario.js";

const HOUR = 3_600_000;
const zone = "zone" as SpaceId;
const [loom, beam] = ["loom", "ridge-beam"] as ObjectId[] as [ObjectId, ObjectId];
const persona = (id: string) => personaHolder(id as WorldPersonaId);
const [ada, bo] = [persona("ada"), persona("bo")];
const [jo, mae] = ["jo", "mae"].map((id) => characterHolder(id as ObjectId)) as [Holder, Holder];

const thing = (id: string) => ({ id, name: id, description: id });
const policy = {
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
} as never;

/** Four people, a loom and a beam in one room; Jo alone knows the ferry knot. */
async function workshop() {
  const movable = { containment: { kind: "object", capacity: 1 } } as object;
  const talker = { conversationMode: "cognitive" } as object;
  const base = await spatialFixture([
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
  const at = (person: Holder) => ({ person, spaceId: zone, roles: [] });
  return {
    ties: (who: Holder) => knowHowDenial(policy, state, who, "tie", "ferry")?.code,
    teach: (by: Holder, to: Holder) => commit(decideTeaching(policy, state, by, "ferry-knot", to)),
    works: (who: Holder) => {
      const tired = tiredDenial(policy, state, who);
      return commit(tired ?? { ok: true, events: workDone(policy, state, who) });
    },
    ask: (by: Holder, what: ObjectId, to: Holder) =>
      commit(decideLiftAsk(policy, { state, possessions: [] }, at(by), what, to)),
    accept: (who: Holder, what: ObjectId, by: Holder) =>
      commit(decideLiftAccept(policy, { state, possessions: [] }, at(who), what, by)),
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
    lift: () => openLifts(state)[0],
    later(ms: number) {
      const simulationTime = (state.simulationTime + BigInt(ms)) as SimTimeMs;
      state = createWorldState({ ...state, simulationTime });
    },
  };
}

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
