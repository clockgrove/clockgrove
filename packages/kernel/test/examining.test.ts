// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: Looking closely weighs and counts an amount as it is now, to the unit only for a
//   holder whose senses reach it, tells a body without sight nothing by sight, and is seen by characters with needs alone
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldEntity } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  countedAmounts,
  countedHandle,
  emptyVisitorSenses,
  examineThing,
  examiningWitnesses,
  lookAsVisitor,
  withAmounts,
} from "../src/index.js";
import { mover } from "./spatial.scenario.js";

const [zone, me] = ["zone" as SpaceId, "me" as WorldPersonaId];
const logs = (id: string, quantity: number, extra: Partial<WorldEntity> = {}) =>
  mover(id, [0n, 0n], { resource: { kind: "log", quantity }, ...extra });
const thing = (id: string) => ({ id, name: id, description: `A ${id}.` });
const fact = (subject: string, name: string, value: unknown, secret?: true) => ({
  subject,
  fact: name,
  value,
  ...(secret && { secret }),
});
const state = {
  entities: [
    logs("pile", 17),
    logs("part", 8, { made: true, partOf: "pile" as ObjectId }),
    logs("empty", 0),
    mover("chest", [0n, 0n]),
    mover("bar", [0n, 0n], { containment: { containerId: "chest" as ObjectId } } as never),
    mover("desk", [0n, 0n], { useCondition: { mark: 3 } }),
    mover("needy", [0n, 0n], { needs: {} } as never),
    mover("talker", [0n, 0n], { conversationMode: "cognitive" } as never),
    mover("dead", [0n, 0n], { needs: {}, lifecycle: { status: "dead" } } as never),
  ],
} as never;
const map = (dark: boolean, ...own: object[]) =>
  ({
    spaces: [
      { id: "zone", name: "Zone", description: "A room.", exits: [], ...(dark && { dark }) },
    ],
    entities: ["pile", "empty", "chest", "bar", "desk"].map(thing),
    heaps: [{ id: "part", name: "logs", article: "several", description: "Several logs." }],
    amounts: { schemaVersion: 1, kinds: [{ kind: "log", one: "log", many: "logs", mass: 1000 }] },
    facts: [
      fact("pile", "mass", 50),
      fact("chest", "mass", 2000),
      fact("bar", "mass", 90_000, true),
      ...own,
    ],
  }) as never;
const examine = (target: string, { dark = false, held = false } = {}, ...own: object[]) => {
  const holder = { kind: "persona", personaId: me };
  const possessions = held ? [{ objectId: target, holder }] : [];
  const here = { spaceId: zone, personaId: me, senses: emptyVisitorSenses };
  const looked = examineThing(map(dark, ...own), { state, possessions } as never, here, target);
  if (!looked.ok) throw new Error(looked.reason);
  const { text, facts } = looked.examined;
  return { text, facts: facts.map(({ fact, value }) => [fact, value]) };
};

it("weighs and counts what is there now, to the unit only for its holder", () => {
  expect(examine("pile")).toEqual({
    text: "A pile. It is heavy. About twenty logs.",
    facts: [
      ["mass", "heavy"],
      ["amount", "about twenty"],
    ],
  });
  // By touch alone, an amount an act divided off still says how many it is.
  expect(examine("part", { dark: true, held: true })).toEqual({
    text: "It is heavy. Several logs.",
    facts: [
      ["mass", "heavy"],
      ["amount", 8],
    ],
  });
  expect(examine("part").text).toBe("Several logs. It is heavy.");
  expect(examine("empty").facts).toEqual([["amount", "no"]]);
  // A secret weight inside is in no part of the answer.
  expect(examine("chest").facts).toEqual([["mass", "weighty"]]);
});

it("tells a body without sight nothing by sight, in the look beside the answer too", () => {
  const deaf = fact("visitor", "senses", ["hearing"]);
  expect(examine("desk", {}, deaf)).toEqual({
    text: "You notice nothing more about it.",
    facts: [],
  });
  const observer = { personaId: me, senses: emptyVisitorSenses };
  const blind = Object.assign(map(false), { bodySenses: ["hearing"] } as const);
  const look = lookAsVisitor(blind, zone, state, [], observer);
  expect(look).toMatchObject({
    name: "Somewhere",
    description: "You cannot see.",
    entities: [],
    exits: [],
  });
  expect(JSON.stringify(look)).not.toMatch(/mark|twenty|several/iu);
  const known = lookAsVisitor(blind, zone, state, [], {
    personaId: me,
    senses: {
      ...emptyVisitorSenses,
      discoveries: [
        { kind: "discovered", personaId: me, objectId: "desk" as ObjectId },
        { kind: "discovered", personaId: "other" as typeof me, objectId: "chest" as ObjectId },
      ],
    },
  });
  expect(known.ok && known.entities).toEqual([
    { id: "desk", name: "desk", description: "You cannot see it." },
  ]);
});

it("counts what is held only by a sense that reaches it", () => {
  const possessions = ["pile", "flock"].map((objectId) => ({
    objectId,
    holder: { kind: "persona", personaId: me },
  }));
  const flock = logs("flock", 5, { needs: {} } as never);
  const current = { state: { entities: [logs("pile", 17), flock] }, possessions } as {
    state: never;
    possessions: never;
  };
  const here = { spaceId: zone, personaId: me, senses: emptyVisitorSenses };
  const counted = (lit: boolean, ...own: object[]) => {
    const { entities, ...rest } = map(!lit, ...own) as { entities: object[] };
    const policy = { ...rest, entities: [...entities, thing("flock")] } as never;
    return countedAmounts(policy, current, me, (held) =>
      countedHandle(policy, current.state, here, held),
    ).map(({ count }) => count);
  };
  const body = (...senses: string[]) => fact("visitor", "senses", senses);
  expect([counted(true), counted(false)]).toEqual([[17, 5], [17]]);
  expect([counted(true, body("touch")), counted(true, body("sight"))]).toEqual([[17], [17, 5]]);
  expect([counted(false, body("sight")), counted(true, body("hearing"))]).toEqual([[], []]);
});

it("names an amount by its number only to a body that can count it there", () => {
  const made = { made: true } as const;
  const entities = [
    logs("one", 1, made),
    logs("two", 2, made),
    logs("alone", 1, { ...made, individual: { name: "log" } }),
    logs("dolly", 1, { ...made, individual: { name: "Dolly" } }),
  ];
  const names = (lit: boolean, ...senses: string[]) => {
    const policy = map(false, fact("visitor", "senses", senses)) as Parameters<
      typeof withAmounts
    >[0];
    return withAmounts(policy, policy.amounts, { entities }, lit).heaps?.map(({ name }) => name);
  };
  const [counted, alike] = [
    ["log", "logs", "log", "Dolly"],
    ["logs", "logs", "logs", "Dolly"],
  ];
  expect([names(true, "sight"), names(true, "touch")]).toEqual([counted, counted]);
  expect([names(true, "hearing", "smell"), names(false, "sight", "touch")]).toEqual([alike, alike]);
});

it("is seen by every living character there", () => {
  const seen = (dark: boolean) => examiningWitnesses(state, zone, me, dark, undefined);
  expect([seen(false), seen(true)]).toEqual([["needy", "talker"], []]);
});
