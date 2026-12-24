// test-tier: 0
// test-seconds: 3
// test-claim: Parts of a building hold each other up: taking out the right post warns whoever could
//   tell, then brings what it carried down in a fixed order, each fall naming the one before it
//   back to the act
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  type PlainFactRecord,
  parseStructure,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
import { ordinarySnapshot } from "../src/private-game.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";
import { editVisitorPolicy } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const hall = "beacon.hall";
const gallery = "beacon.gallery";
const tower = "beacon.tower";

// A 40-part building, every part oak: [id, kind, place, mass kg, bears kg, rests on, joined to].
// The gallery floor F weighs 640 kg with all it carries and rests on beams A and B, each bearing
// 400 kg: A alone cannot bear it. A rests on posts p1 and p2, either of which bears all of A
// (380 kg); B rests on p3 alone. So p1 is a redundant post and p3 is the right one.
type Row = [string, string, string, number, number, string[], string[]];
const ROWS: Row[] = [
  ...["p1", "p2", "p3", "p4", "p5", "p6"].map((id): Row => [id, "post", hall, 40, 400, [], []]),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n): Row => [`h${n}`, "panel", hall, 30, 100, [], []]),
  ["hd1", "door", hall, 20, 100, [], ["h1"]],
  ["hd2", "door", hall, 20, 100, [], ["h2"]],
  ["a", "beam", hall, 60, 400, ["p1", "p2"], []],
  ["b", "beam", hall, 60, 400, ["p3"], []],
  ["e", "beam", hall, 60, 400, ["p5", "p6"], []],
  ["f", "floor", gallery, 80, 600, ["a", "b"], []],
  ["g", "floor", gallery, 80, 300, ["e"], []],
  ["q1", "post", gallery, 40, 200, ["f"], []],
  ["q2", "post", gallery, 40, 200, ["f"], []],
  ...[1, 2, 3, 4, 5, 6].map((n): Row => [`w${n}`, "panel", gallery, 30, 50, ["f"], []]),
  ["q3", "post", gallery, 40, 200, ["g"], []],
  ["w7", "panel", gallery, 30, 50, ["g"], []],
  ["d", "door", gallery, 20, 100, [], ["w1"]],
  ["d2", "door", gallery, 20, 100, [], ["w7"]],
  ["c", "beam", gallery, 60, 250, ["q1", "q2"], []],
  ["t", "floor", tower, 80, 200, ["c"], []],
  ...[1, 2, 3, 4].map((n): Row => [`x${n}`, "panel", tower, 30, 50, ["t"], []]),
  ["xd", "door", tower, 20, 100, [], ["x1"]],
];
const full = (id: string) => `beacon.${id}`;
const FACTS: PlainFactRecord[] = [
  ...ROWS.flatMap(([id, , , mass]) => [
    { subject: full(id), fact: "mass", status: "confirmed", value: mass * 1000 } as const,
    { subject: full(id), fact: "material", status: "confirmed", value: "oak" } as const,
  ]),
  { subject: "beacon.hammer", fact: "mass", status: "confirmed", value: 3000 },
  { subject: "beacon.hammer", fact: "material", status: "confirmed", value: "ash and iron" },
];

async function building() {
  const source = await buildVisitorWorldSource();
  const { manifest, resources } = source;
  const write = async (path: string, value: unknown) => {
    const bytes = encodeResource(value);
    resources[path] = bytes;
    return { path, version: 1, sha256: await sha256Hex(bytes) };
  };
  const larder = decodeResource(resources["actors/larder.json"]!, "actors/larder.json") as Json;
  for (const [id, , space] of ROWS) {
    const archetype = { id: `${full(id)}-kind`, version: 1 };
    const state = { kind: "object", capacity: 1 };
    const kind = {
      ...archetype,
      traits: [],
      components: {
        "clockgrove.containment": { type: "clockgrove.containment", version: 1, state },
      },
    };
    manifest.archetypes.push({ id: archetype.id, ...(await write(`archetypes/${id}.json`, kind)) });
    const actor = {
      ...larder,
      id: full(id),
      archetype,
      placement: { ...larder.placement, space: { id: space, version: 1 } },
    };
    manifest.actors.push({ id: full(id), ...(await write(`actors/${id}.json`, actor)) });
  }
  await editVisitorPolicy(source, (policy) => ({
    ...policy,
    entities: [
      ...policy.entities,
      ...ROWS.map(([id, kind]) => ({
        id: full(id),
        name: `${kind} ${id}`,
        description: `An oak ${kind}.`,
      })),
    ],
    game: {
      visitors: { maximum: 2 },
      structure: ROWS.map(([id, part, , , bears, restsOn, joinedTo]) => ({
        id: full(id),
        part,
        bears: bears * 1000,
        ...(restsOn.length && { restsOn: restsOn.map(full) }),
        ...(joinedTo.length && { joinedTo: joinedTo.map(full) }),
      })),
    },
  }));
  manifest.facts = FACTS.sort((x, y) =>
    `${x.subject} ${x.fact}` < `${y.subject} ${y.fact}` ? -1 : 1,
  );
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const path = "policies/visitors.json";
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const definition = {
    state: seeded.value.bundle.state,
    policy: {
      ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
      spaceDefinitions: validated.value.spaces,
      facts: validated.value.facts!,
    },
  };
  return { world: createPrivateGameWorld(definition, issuer), issuer };
}

const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const hit = (session: PlayableGameSession, target: string) =>
  session.act({ kind: "hit", toolId: hammer, targetId: full(target) });
const ok = (answer: ReturnType<PlayableGameSession["act"]>) => {
  if (answer.refusal) throw new Error(answer.refusal.reason);
  return answer;
};
const short = (id: string) => id.replace("beacon.", "");
const story = (session: PlayableGameSession, thing?: string) =>
  session.thingHistory!(thing).changes.map((change) =>
    [
      short(change.thing),
      change.how,
      change.to,
      change.after && short(change.after),
      change.on && short(change.on),
      change.place,
    ]
      .filter(Boolean)
      .join(" "),
  );

it("a 40-part building stands without its redundant post, and taking out the right post warns, then brings the gallery floor down after it in a fixed order", async () => {
  const { world, issuer } = await building();
  const things = (session: PlayableGameSession) =>
    ordinarySnapshot(session.snapshot()).state.entities.length;

  // Either of a beam's two posts bears it alone: p1 breaks and nothing falls, nobody is warned.
  const spare = world.start(issuer);
  ok(spare.act({ kind: "pickup", objectId: hammer }));
  ok(hit(spare, "p1"));
  ok(hit(spare, "p1"));
  expect(story(spare)).toEqual(["p1 blow cracked", "p1 blow broken"]);

  const ann = world.start(issuer, { name: "Ann" });
  const joined = world.join(issuer, ann, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  ok(ann.act({ kind: "pickup", objectId: hammer }));
  ok(hit(ann, "p3"));
  const before = things(ann);
  // Ann can see the post she is breaking, and the beam would come down where she and Bo stand.
  const warned = hit(ann, "p3");
  expect(warned.refusal?.code).toBe("would-fall");
  expect(warned.refusal?.reason).toMatch(
    /^That would bring .*beam b.* down on you and Bo\. Do it again to go ahead\.$/u,
  );
  expect(story(ann)).toEqual(["p3 blow cracked"]);

  const started = performance.now();
  ok(hit(ann, "p3"));
  const settle = performance.now() - started;
  // B loses its only post; A cannot bear the floor alone and lands on p1, breaking it; the floor
  // then falls onto p2, breaking it; then all the floor held, in settling order, then the tower.
  const fell = [
    "q1",
    "q2",
    "w1",
    "w2",
    "w3",
    "w4",
    "w5",
    "w6",
    "d",
    "c",
    "t",
    "x1",
    "x2",
    "x3",
    "x4",
    "xd",
  ];
  const expected = [
    "p3 blow cracked",
    "p3 blow broken",
    `b collapse fallen p3 ${hall}`,
    `a collapse fallen b p1 ${hall}`,
    "p1 blow broken a",
    `f collapse fallen p1 p2 ${hall}`,
    "p2 blow broken f",
    ...fell.map((id, index) => `${id} collapse fallen ${index ? fell[index - 1] : "p2"} ${hall}`),
  ];
  expect(story(ann)).toEqual(expected);
  // Why is the floor down there? Its record walks back through p1, the beam and b to the act.
  expect(story(ann, full("f"))).toEqual(expected.slice(0, 6));
  // Each cites the act that broke p3; only the crack before it cites the first blow.
  const causes = ann.thingHistory!(full("f")).changes.map(({ cause }) => cause);
  expect(new Set(causes.slice(1))).toEqual(new Set([causes[1]]));
  expect(causes[0]).toBeLessThan(causes[1]!);
  // Every part still standing stays where it was; every fallen one lies in the hall.
  const state = ordinarySnapshot(ann.snapshot()).state;
  expect(
    state.entities
      .filter(({ objectId }) => fell.includes(short(objectId)))
      .every(({ spaceId }) => spaceId === hall),
  ).toBe(true);
  expect(state.entities.find(({ objectId }) => objectId === full("g"))?.spaceId).toBe(gallery);

  // The same acts end the same way, and the journal replays to the same game, warning included.
  const again = world.start(issuer, { name: "Ann" });
  world.join(issuer, again, { name: "Bo" });
  for (const act of ["pickup", "p3", "p3", "p3"])
    act === "pickup" ? again.act({ kind: "pickup", objectId: hammer }) : hit(again, act);
  expect(story(again)).toEqual(expected);
  const journal = ann.snapshot().journal;
  expect(journal.filter((entry) => entry.kind === "warned")).toHaveLength(1);
  expect(world.resume(issuer, journal).thingHistory!()).toEqual(ann.thingHistory!());

  const falls = expected.length - 2;
  process.stdout.write(
    `40-part building: ${ROWS.length} parts; things ${before} before, ${things(ann)} after; ${falls} events (${fell.length + 3} falls, 2 blows); settled in ${settle.toFixed(1)} ms\n`,
  );
  expect(ROWS).toHaveLength(40);
  expect(settle).toBeLessThan(1000);
});

it("someone who could not tell is not warned: breaking the gallery floor from above brings parts down on the hall", async () => {
  const { world, issuer } = await building();
  const ann = world.start(issuer, { name: "Ann" });
  const bo = world.join(issuer, ann, { name: "Bo" });
  if (!bo.ok) throw new Error(bo.refusal.reason);
  ok(ann.act({ kind: "pickup", objectId: hammer }));
  ok(bo.session.act({ kind: "claim", objectId: decodeOpaqueId(full("a"), "ObjectId") }));
  ok(ann.act({ kind: "move", exit: "north" }));
  ok(hit(ann, "f"));
  // A falling part would strike Bo's beam in the hall, out of Ann's sight: she hears only no.
  expect(hit(ann, "f").refusal).toEqual({ code: "not-yours", reason: "That can't be done." });
  const annId = "visitor-person-1";
  ok(
    bo.session.act({
      kind: "allow",
      objectId: decodeOpaqueId(full("a"), "ObjectId"),
      personId: annId,
    }),
  );
  // Bo stands in the hall below, out of Ann's sight: the floor breaks with no warning.
  ok(hit(ann, "f"));
  const landed = ann.thingHistory!().changes.filter(({ how }) => how === "collapse");
  expect(landed[0]).toMatchObject({
    thing: full("q1"),
    after: full("f"),
    on: full("a"),
    place: hall,
  });
});

it("refuses a structure whose parts hold themselves up or name a part it lacks", () => {
  const entities = [{ id: "a" }, { id: "b" }] as never;
  const part = (id: string, restsOn: string[]) => ({ id, part: "post", bears: 1, restsOn });
  expect(() =>
    parseStructure([part("a", ["b"]), part("b", ["a"])], "game.structure", { entities }),
  ).toThrow(/holds itself up/u);
  expect(() => parseStructure([part("a", ["c"])], "game.structure", { entities })).toThrow(
    /unknown part/u,
  );
});

it("a claimer reads the fallen part they claim whole, and the parts it fell after only as any visitor", async () => {
  const { world, issuer } = await building();
  const ann = world.start(issuer, { name: "Ann" });
  const joined = world.join(issuer, ann, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  ok(bo.act({ kind: "claim", objectId: decodeOpaqueId(full("a"), "ObjectId") }));
  ok(ann.act({ kind: "pickup", objectId: hammer }));
  ok(hit(ann, "p3"));
  // Breaking p3 would bring down Bo's beam: Ann, who can see both, is told why, and nothing changes.
  const refused = hit(ann, "p3");
  expect(refused.refusal).toEqual({
    code: "not-yours",
    reason: "That would bring down the beam a, which is Bo's; they have not let you.",
  });
  expect(story(ann)).toEqual(["p3 blow cracked"]);
  // Once Bo says yes, Ann is warned as anyone is, and her repeat brings the beam down.
  ok(
    bo.act({
      kind: "allow",
      objectId: decodeOpaqueId(full("a"), "ObjectId"),
      personId: "visitor-person-1",
    }),
  );
  expect(hit(ann, "p3").refusal?.code).toBe("would-fall");
  ok(hit(ann, "p3"));
  expect(story(ann, full("a")).at(-1)).toBe(`a collapse fallen b p1 ${hall}`);
  // Beam a fell after b, and b after p3, which Ann broke: Bo claims only a.
  const whole = ann.thingHistory!(full("a")).changes;
  const told = bo.thingHistory!(full("a")).changes;
  expect(told.map(({ thing }) => short(thing))).toEqual(["p3", "p3", "a"]);
  const mine = (change: (typeof told)[number]) => change.thing === full("a");
  expect(told.filter(mine)).toEqual(whole.filter(mine));
  for (const change of told.filter((change) => !mine(change)))
    expect(whole).not.toContainEqual(change);

  // Ann started the game, so she can put back what fell, once what held it stands again.
  const restore = (id: string) => ann.act({ kind: "restore", objectId: full(id) });
  expect(restore("a").refusal?.reason).toMatch(/^Put back what held up .*beam a.* first\.$/u);
  ok(restore("p1"));
  ok(restore("a"));
  expect(story(ann, full("a")).at(-1)).toBe(`a restore standing ${hall}`);
  const beam = ordinarySnapshot(ann.snapshot()).state.entities.find(
    ({ objectId }) => objectId === full("a"),
  );
  expect(beam?.spaceId).toBe(hall);
  // With b and p3 still down, p1 alone holds up a, the floor f and all f carries: the restore that
  // would load p1 past what it bears is refused and changes nothing, so a later act elsewhere is
  // never blamed for a fall it did not cause.
  const upper = ["f", "q1", "q2", "w1", "w2", "w3", "w4", "w5", "w6", "d", "c", "t"];
  const refusals = upper.map((id) => [id, restore(id).refusal?.reason] as const);
  const [heavy, reason] = refusals.find(([, reason]) => reason) ?? [];
  expect(heavy).toBe("d");
  expect(reason).toMatch(/^The post p1 could not bear .*door d.* back yet/u);
  expect(story(ann, full("d")).at(-1)).toBe(`w6 restore standing ${gallery}`);
  expect(
    ordinarySnapshot(ann.snapshot()).state.entities.find(({ objectId }) => objectId === full("p1"))
      ?.spaceId,
  ).toBe(hall);
});
