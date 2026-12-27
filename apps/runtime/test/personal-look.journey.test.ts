// test-tier: 0
// test-seconds: 0.2
// test-claim: Living looks preserve personal distinctions, touch counts and carried details without lending sight.
import "../src/world-commands.js";
import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import type { VisitorIdentity, WorldEntity, WorldState } from "@clockgrove/domain";
import {
  decideVisitorSense,
  holdingView,
  lookAsVisitor,
  placeBody,
  recordDiscovery,
  recordHolder,
  resolveVisitorTarget,
  sensesOf,
  type VisitorMap,
  visitorsOf,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { decodeWorldLook } from "../../../packages/client/src/index.js";
import { mover, spatialFixture } from "../../../packages/kernel/test/spatial.scenario.js";
import { livingLook } from "../src/visitor-look.js";
import { carryingLookFamily } from "../src/visitor-looks/families/carrying.js";
import type { Look } from "../src/visitor-looks/family.js";

const person = (personaId: string) =>
  ({ personaId, principalId: personaId, worldMembershipId: personaId }) as VisitorIdentity;
const ada = person("ada"),
  ben = person("ben");
const hand = ({ personaId }: VisitorIdentity) => ({ kind: "persona" as const, personaId });
const zone = "zone" as SpaceId;
const id = (name: string) => name as ObjectId;
const thing = (id: string) => ({ id, name: id, description: "Blue " + id + "." });
function map(entities: VisitorMap["entities"], dark = false): VisitorMap {
  return {
    entrySpaceId: zone,
    spaces: [{ ...thing(zone), exits: [], dark }],
    entities,
    mobility: {
      archetypes: [{ id: "fixture.object", mobility: "world", container: { open: true } }],
      bindings: [],
      acceptsGifts: [],
    },
  };
}
async function join(policy: VisitorMap, extra: Record<string, Partial<WorldEntity>> = {}) {
  let state = (
    await spatialFixture(policy.entities.map((item) => mover(item.id, [0n, 0n], extra[item.id])))
  ).partition.state;
  for (const player of [ada, ben])
    state = placeBody(
      state,
      player,
      { kind: "joined", spaceId: zone },
      ("join-" + player.personaId) as EventId,
    );
  return state;
}
function here(state: WorldState, visitor = ada) {
  const people = visitorsOf(state);
  return {
    current: { state, possessions: people.held() },
    observer: { spaceId: zone, personaId: visitor.personaId, senses: sensesOf(people, visitor) },
  };
}
async function look(policy: VisitorMap, state: WorldState, visitor = ada) {
  const {
    current: { possessions },
    observer,
  } = here(state, visitor);
  const view = lookAsVisitor(policy, zone, state, possessions, observer);
  if (!view.ok) throw Error(view.reason);
  const read = {
    view,
    state,
    visitor,
    authorization: visitor,
    sight: { policy, possessions, observer },
  } as unknown as Look;
  const carried = await carryingLookFamily.looks![0]!.show(read);
  return decodeWorldLook({ ...livingLook(read).view, ...carried });
}

it("lists each matching lamp with wear, flame and total grams, and keeps a hand private", async () => {
  const policy = {
    ...map(["one", "two"].map((key) => ({ ...thing(key), group: "lamps", light: true }))),
    carrying: true as const,
    facts: ["one", "two"].map((subject) => ({ subject, fact: "mass" as const, value: 123 })),
  };
  let state = await join(policy, { one: { useCondition: { mark: 2 }, burning: true } });
  for (const key of ["one", "two"]) state = recordHolder(state, id(key), hand(ada));
  const seen = await look(policy, state);
  expect(seen.loadGrams).toBe(246);
  expect(seen.carried).toEqual([
    {
      id: "visitor-group-0",
      name: "lamps",
      description: "Blue one. It bears a moderate mark.",
      lit: true,
    },
    { id: "visitor-group-0", name: "lamps", description: "Blue one.", lit: false },
  ]);
  expect((await look(policy, state, ben)).carried).toBeUndefined();
  const pieces = [{ id: "ace", name: "Ace" }];
  const holding = (who: VisitorIdentity) =>
    holdingView(
      [{ id: "cards", pieces }] as never,
      [{ holding: "cards", hands: [{ ...ada, pieces: ["ace"] }] }] as never,
      who,
      [],
    );
  expect(decodeWorldLook({ ok: true, ...seen, holding: holding(ada) }).holding?.pieces).toEqual([
    { ...pieces[0], private: true },
  ]);
  expect(holding(ben)).toBeUndefined();
});

it("shows a lamp through an open lid in darkness without naming its box", async () => {
  const policy = map([thing("box"), { ...thing("lamp"), light: true }, thing("coin")], true);
  const inside = { containment: { kind: "object" as const, capacity: 1, containerId: id("box") } };
  const state = await join(policy, {
    box: { containment: { kind: "object", capacity: 3 } },
    lamp: inside,
    coin: inside,
  });
  expect((await look(policy, state)).entities).toEqual([
    { id: "lamp", name: "lamp", description: "You cannot see it.", lit: false },
  ]);
  const closed = {
    ...policy,
    mobility: {
      ...policy.mobility!,
      archetypes: [
        { id: "fixture.object", mobility: "world" as const, container: { open: false } },
      ],
    },
  };
  expect((await look(closed, state)).entities).toEqual([]);
});

it("reveals a drop in the light to a stranger and hides the look of a dark gift", async () => {
  const items = [{ ...thing("key"), discoverBy: "touch" as const }];
  const policy = map(items);
  let state = await join(policy);
  expect((await look(policy, state, ben)).entities).toEqual([]);
  state = recordHolder(recordDiscovery(state, ada, id("key")), id("key"), hand(ada));
  const gift = recordDiscovery(
    recordHolder(state, id("key"), hand(ben), { gift: true }),
    ben,
    id("key"),
  );
  expect((await look(map(items, true), gift, ben)).carried).toEqual([
    { id: "visitor-object-0", name: "key", description: "You cannot see it." },
  ]);
  state = recordHolder(state, id("key"), null);
  expect((await look(policy, state, ben)).entities).toEqual([
    { ...thing("key"), id: "visitor-object-0" },
  ]);
  const { current, observer } = here(state, ben);
  expect(resolveVisitorTarget(policy, current, observer, "visitor-object-0")).toEqual({
    ok: true,
    objectId: "key",
  });
  expect((await look(map(items, true), state, ben)).entities).toEqual([]);
});

it("remembers a member found by ear alongside the rest of its group", async () => {
  const items = ["red", "gold"].map((key) => ({
    ...thing(key),
    group: "bells",
    discoverBy: key === "red" ? ("listen" as const) : ("touch" as const),
  }));
  let state = await join(map(items, true));
  const { current, observer } = here(state);
  const heard = decideVisitorSense(map(items, true), current, observer, { kind: "listen" });
  if (!heard.ok || heard.facts[0]?.kind !== "discovered") throw Error("no bell");
  state = recordDiscovery(state, ada, heard.facts[0].objectId);
  const policy = map(items);
  const group = { id: "visitor-group-0", name: "bells", description: "Blue red." };
  expect((await look(policy, state)).entities).toEqual([
    { ...thing("red"), id: "visitor-object-0" },
    group,
  ]);
  expect((await look(policy, state, ben)).entities).toEqual([group]);
  expect(resolveVisitorTarget(policy, current, here(state).observer, "visitor-object-0")).toEqual({
    ok: true,
    objectId: "red",
  });
});

it("counts by touch without revealing the colour of a pile", async () => {
  const policy: VisitorMap = {
    ...map([{ ...thing("pile"), discoverBy: "touch", group: "stacks" }]),
    bodySenses: ["touch"],
    amounts: {
      schemaVersion: 1,
      kinds: [
        {
          kind: "log",
          one: "log",
          many: "logs",
          mass: 1000,
          splits: true,
          archetypeId: "fixture.object",
        },
      ],
    },
  };
  const state = await join(policy, { pile: { resource: { kind: "log", quantity: 20 } } });
  const { current, observer } = here(state);
  const felt = decideVisitorSense(policy, current, observer, { kind: "touch" });
  if (!felt.ok || felt.facts[0]?.kind !== "discovered") throw Error("no pile");
  const found = recordDiscovery(state, ada, felt.facts[0].objectId);
  expect((await look(policy, found)).entities).toEqual([
    { id: "visitor-object-0", name: "pile", description: "You cannot see it. About twenty logs." },
  ]);
  expect((await look({ ...policy, bodySenses: ["hearing"] }, found)).entities[0]?.description).toBe(
    "You cannot see it.",
  );
});
