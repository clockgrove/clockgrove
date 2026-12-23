import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  characterTalkPrompt,
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type GameAnswer,
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

// The lighthouse: the hall (Hammer, Axe, a locked Chest) north to the gallery, up to the lantern room, and
// the oil store east of the hall. The keeper owns the Hammer, the Axe and the Chest; its day is
// four turns in the hall, then four in the store. The pilot's is six in the gallery, then six in
// the hall. Visitors are tall, and the hall's floor is soft.
const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const axe = decodeOpaqueId("beacon.axe-01", "ObjectId");
const KEEPER = "beacon.master";
const PILOT = "beacon.pilot";

const keeper = {
  id: KEEPER,
  placeId: "beacon.hall",
  persona: "The lighthouse keeper.",
  speech: "Short and dry.",
  unavailable: "The keeper says nothing.",
  owns: ["beacon.hammer", "beacon.axe-01", "beacon.chest"],
  rounds: [
    { placeId: "beacon.hall", turns: 4 },
    { placeId: "beacon.store", turns: 4 },
  ],
};
// A keeper that keeps to the hall all day.
const { rounds: _, ...homebody } = keeper;
const pilot = {
  id: PILOT,
  placeId: "beacon.gallery",
  persona: "The harbour pilot.",
  speech: "Gruff.",
  unavailable: "The pilot only grunts.",
  rounds: [
    { placeId: "beacon.gallery", turns: 6 },
    { placeId: "beacon.hall", turns: 6 },
  ],
  trusts: { [KEEPER]: 8000 },
};
const chestLock = {
  id: "beacon.chest-lock",
  kind: "lock",
  on: { entityId: "beacon.chest" },
  word: "mariner",
  withstands: 30,
};

function fact(subject: string, name: string, value: string): PlainFactRecord {
  return { subject, fact: name, status: "confirmed", value } as PlainFactRecord;
}

async function lighthouse(
  game: { characters?: readonly object[]; rain?: object; fastenings?: readonly object[] } = {},
) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    game: {
      visitors: { maximum: 2 },
      characters: game.characters ?? [keeper, pilot],
      ...(game.fastenings?.length !== 0 && { fastenings: game.fastenings ?? [chestLock] }),
      ...(game.rain && { rain: game.rain }),
    },
  }));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const facts = [fact("beacon.hall", "footing", "soft"), fact("visitor", "height", "tall")];
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...policy, spaceDefinitions: validated.value.spaces, facts },
    },
    issuer,
  );
  const ada = world.start(issuer, { name: "Ada" });
  const join = () => {
    const joined = world.join(issuer, ada, { name: "Bo" });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  return { world, ada, join };
}

function done(session: { act(action: GameAction): GameAnswer }, action: GameAction) {
  const answer = session.act(action);
  expect(answer.refusal, JSON.stringify(action)).toBeUndefined();
  return answer;
}

/** Turns that are no deed: a walk to the gallery and back. */
function pace(session: PlayableGameSession, times: number) {
  for (let i = 0; i < times; i++) {
    done(session, { kind: "move", exit: "north" });
    done(session, { kind: "move", exit: "south" });
  }
}

const beliefs = (session: PlayableGameSession, characterId: string) =>
  session.beliefsOf!(characterId)!.beliefs;
const standing = (session: PlayableGameSession, characterId: string, face: string) =>
  session.beliefsOf!(characterId)!.standings.find((held) => held.face === face);
const people = (answer: GameAnswer) => answer.people.map(({ id }) => id);

it("lets each character perceive a deed with only what its senses gave it", async () => {
  const { ada } = await lighthouse({ fastenings: [] });
  // Turn 1, in the lit hall, under the keeper's eyes: the keeper owns the Hammer.
  done(ada, { kind: "pickup", objectId: hammer });
  expect(beliefs(ada, KEEPER)).toEqual([
    {
      turn: 1,
      kind: "took",
      place: "beacon.hall",
      thing: "the Hammer",
      owner: KEEPER,
      about: { face: "visitor-person-1", height: "tall" },
      sure: 9000,
      source: "seen",
      since: 1,
    },
  ]);
  // The pilot, in the gallery, neither saw nor heard a quiet taking.
  expect(beliefs(ada, PILOT)).toEqual([]);
  // A shove is a deed against a person; a kind one is putting the Hammer back where its owner sees.
  done(ada, { kind: "shove", characterId: KEEPER });
  done(ada, { kind: "drop", objectId: hammer });
  expect(beliefs(ada, KEEPER).map(({ kind, thing, source }) => [kind, thing, source])).toEqual([
    ["took", "the Hammer", "seen"],
    ["shoved", "the Keeper", "seen"],
    ["returned", "the Hammer", "seen"],
  ]);
  // A shove of a character elsewhere is refused.
  expect(ada.act({ kind: "shove", characterId: PILOT }).refusal?.code).toBe("not-present");
});

it("hears a forcing from the next room as a sound, with no face or height", async () => {
  const { ada } = await lighthouse();
  done(ada, { kind: "force", target: "beacon.chest" });
  // The keeper stands in the hall and sees it; the pilot, one passage away, only hears a crash.
  expect(beliefs(ada, KEEPER)[0]).toMatchObject({
    kind: "forced",
    owner: KEEPER,
    about: { face: "visitor-person-1", height: "tall" },
    source: "seen",
  });
  expect(beliefs(ada, PILOT)).toEqual([
    expect.objectContaining({ kind: "forced", about: {}, sure: 9000, source: "heard" }),
  ]);
});

it("passes word on only when characters meet, told weaker than seen and weighted by trust", async () => {
  const { ada } = await lighthouse({ fastenings: [] });
  done(ada, { kind: "pickup", objectId: hammer });
  // Turns 2 to 7: the keeper goes to the store, the pilot comes to the hall; they have not met.
  pace(ada, 3);
  expect(beliefs(ada, PILOT)).toEqual([]);
  // Turn 8 ends with both in the hall: the keeper tells the pilot, who trusts it 8000.
  done(ada, { kind: "move", exit: "north" });
  expect(beliefs(ada, PILOT)).toEqual([
    expect.objectContaining({
      kind: "took",
      about: { face: "visitor-person-1", height: "tall" },
      sure: Math.floor((7500 * 8000) / 10000),
      source: "told",
      teller: KEEPER,
      since: 8,
    }),
  ]);
  expect(beliefs(ada, PILOT)[0]!.sure).toBeLessThan(beliefs(ada, KEEPER)[0]!.sure);
  // A pilot who trusts the keeper little believes it little.
  const doubting = await lighthouse({
    characters: [keeper, { ...pilot, trusts: { [KEEPER]: 2000 } }],
    fastenings: [],
  });
  done(doubting.ada, { kind: "pickup", objectId: hammer });
  pace(doubting.ada, 3);
  done(doubting.ada, { kind: "move", exit: "north" });
  expect(beliefs(doubting.ada, PILOT)[0]).toMatchObject({ sure: 1500, source: "told" });
});

it("refuses a day that does not begin where the character stands", async () => {
  await expect(
    lighthouse({ characters: [{ ...pilot, rounds: [{ placeId: "beacon.hall", turns: 2 }] }] }),
  ).rejects.toThrow("expected a day that begins at the character's placeId");
});

it("lets a character choose to tell another as they meet, unless asked not to", async () => {
  // After six turns the pilot has come to the hall and the keeper gone to the store; at turn 7
  // Ada takes the Axe before the pilot alone.
  const told = await lighthouse({ fastenings: [] });
  pace(told.ada, 3);
  expect(people(told.ada.read())).toEqual([PILOT]);
  done(told.ada, { kind: "pickup", objectId: axe });
  // Turn 8 ends with the keeper back in the hall: the pilot tells it what it saw.
  done(told.ada, { kind: "move", exit: "north" });
  expect(beliefs(told.ada, KEEPER)).toEqual([
    expect.objectContaining({ kind: "took", thing: "the Axe", source: "told", teller: PILOT }),
  ]);
  // Asked not to, at turn 8, the pilot keeps quiet when the keeper returns.
  const hushed = await lighthouse({ fastenings: [] });
  pace(hushed.ada, 3);
  done(hushed.ada, { kind: "pickup", objectId: axe });
  const asked = done(hushed.ada, { kind: "hush", characterId: PILOT });
  expect(asked.speech?.[0]?.text).toBe("The Pilot nods: they will keep it to themselves.");
  expect(people(hushed.ada.read())).toContain(KEEPER);
  done(hushed.ada, { kind: "move", exit: "north" });
  expect(beliefs(hushed.ada, PILOT)).toHaveLength(1);
  expect(beliefs(hushed.ada, KEEPER)).toEqual([]);
  // A character the visitor wronged will not promise it.
  const owner = await lighthouse({ fastenings: [] });
  done(owner.ada, { kind: "pickup", objectId: hammer });
  expect(done(owner.ada, { kind: "hush", characterId: KEEPER }).speech?.[0]?.text).toBe(
    "The Keeper will not promise that.",
  );
});

it("lets characters act on what they believe, a model choosing among the acts offered", async () => {
  const { ada, join } = await lighthouse({ characters: [homebody, pilot], fastenings: [] });
  const bo = join();
  // Ada takes the Hammer before the keeper: one deed seen is enough to refuse her.
  done(ada, { kind: "pickup", objectId: hammer });
  const asked = ada.characterTalk({ characterId: KEEPER });
  if (!asked.ok) throw new Error(asked.refusal.reason);
  expect(asked.request.acts).toEqual(["refuse", "guard", "warn"]);
  expect(asked.request.beliefs).toEqual(['I saw it: "Ada" took the Hammer (I am sure).']);
  expect(characterTalkPrompt(asked.request).prompt).toContain("- [warn] warn the others here");
  // The model warns Bo, who is in the hall too.
  const warned = done(ada, {
    kind: "talk",
    characterId: KEEPER,
    answer: { text: "[warn] Watch that one." },
  });
  expect(warned.speech?.[0]?.text).toBe("Watch that one.");
  expect(bo.perceptions().map(({ perception }) => perception)).toContainEqual({
    kind: "act",
    person: { id: KEEPER, name: "Keeper", kind: "inhabitant" },
    text: "Keeper warns you about Ada.",
  });
  // A tag the rules did not offer is the rules' choice: refuse, said in the keeper's own words
  // when no model answers.
  done(ada, { kind: "talk", characterId: KEEPER, answer: { text: "[forgive] Fine." } });
  const refused = done(ada, { kind: "talk", characterId: KEEPER });
  expect(refused.speech?.[0]?.text).toBe("The Keeper turns away and will not deal with you.");
  // Guarding: from then on, no one takes the keeper's things before it.
  done(ada, { kind: "talk", characterId: KEEPER, answer: { text: "[guard] Hands off." } });
  const guarded = bo.act({ kind: "pickup", objectId: axe }).refusal;
  expect(guarded?.code).toBe("guarded");
  expect(guarded?.reason).toMatch(/^The Keeper guards the Axe and will not let you take it\./);
  // Bo, whom the keeper saw do nothing, is offered no act.
  const boAsks = bo.characterTalk({ characterId: KEEPER });
  expect(boAsks.ok && boAsks.request.acts).toBeUndefined();
});

it("lets a frightened character fetch someone it trusts, and a doubtful one question", async () => {
  const { ada } = await lighthouse({
    characters: [{ ...keeper, trusts: { [PILOT]: 9000 } }, pilot],
    fastenings: [],
  });
  done(ada, { kind: "shove", characterId: KEEPER });
  const asked = ada.characterTalk({ characterId: KEEPER });
  expect(asked.ok && asked.request.acts).toEqual(["refuse", "fetch"]);
  const fetched = done(ada, {
    kind: "talk",
    characterId: KEEPER,
    answer: { text: "[fetch] Pilot! Here!" },
  });
  expect(people(fetched)).toEqual([KEEPER, PILOT]);
  // The pilot, told by the keeper it trusts (6000), questions Ada rather than refuse her.
  const pilotAsks = ada.characterTalk({ characterId: PILOT });
  expect(pilotAsks.ok && pilotAsks.request.acts).toEqual(["question"]);
  expect(done(ada, { kind: "talk", characterId: PILOT }).speech?.[0]?.text).toBe(
    'The Pilot looks you over: "Where were you, and what did you do there?"',
  );
});

it("leaves traces that can be read: a forced lock, and prints in soft ground until rain", async () => {
  const { ada } = await lighthouse({ rain: { every: 10, lasts: 1 } });
  // Turns 1 to 4: Ada walks north and back over the hall's soft floor.
  done(ada, { kind: "move", exit: "north" });
  done(ada, { kind: "move", exit: "south" });
  pace(ada, 1);
  // Turn 5: the keeper is in the store and hears it; it sees no one.
  done(ada, { kind: "force", target: "beacon.chest" });
  expect(beliefs(ada, KEEPER)[0]).toMatchObject({ kind: "forced", about: {}, source: "heard" });
  expect(done(ada, { kind: "move", exit: "north" }).traces).toBeUndefined();
  const back = done(ada, { kind: "move", exit: "south" });
  expect(back.traces).toEqual([
    { kind: "forced", text: "Someone forced the Chest: it is broken, the marks fresh." },
    { kind: "prints", text: "Prints cross the soft ground here, of someone tall." },
  ]);
  // Turn 9 ends with the keeper back in the hall: it reads the broken lock and the prints.
  pace(ada, 1);
  expect(beliefs(ada, KEEPER)[0]).toMatchObject({ kind: "forced", about: { height: "tall" } });
  // Rain at turn 6, with no walk since, leaves the hall only the lock.
  const dry = await lighthouse({ rain: { every: 6, lasts: 1 } });
  done(dry.ada, { kind: "force", target: "beacon.chest" });
  pace(dry.ada, 2);
  expect(dry.ada.read().traces).toHaveLength(2);
  done(dry.ada, { kind: "pickup", objectId: axe });
  expect(dry.ada.read().traces).toEqual([
    { kind: "forced", text: "Someone forced the Chest: it is broken, the marks fresh." },
  ]);
});

it("keeps no global reputation: a deed with no witness is known to no character", async () => {
  const { ada } = await lighthouse({ fastenings: [] });
  // Turn 5: the keeper is in the store and the pilot in the gallery; Ada takes the Axe unseen.
  pace(ada, 2);
  done(ada, { kind: "pickup", objectId: axe });
  pace(ada, 4);
  for (const characterId of [KEEPER, PILOT]) {
    expect(beliefs(ada, characterId)).toEqual([]);
    expect(ada.beliefsOf!(characterId)!.standings).toEqual([]);
  }
  // Nor can any character's talk tell of it, wherever the visitor finds them.
  const searched: string[] = [];
  for (let turn = 0; turn < 12; turn++) {
    for (const characterId of [KEEPER, PILOT]) {
      const asked = ada.characterTalk({ characterId });
      if (asked.ok) searched.push(characterId, JSON.stringify(asked.request));
    }
    done(ada, { kind: "move", exit: turn % 2 ? "south" : "north" });
  }
  expect(new Set(searched.filter((line) => line === KEEPER || line === PILOT))).toEqual(
    new Set([KEEPER, PILOT]),
  );
  expect(searched.join("\n")).not.toMatch(/Axe|took/);
  const plain = (_: string, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value;
  expect(JSON.stringify(ada.snapshot(), plain)).not.toMatch(/reputation|distrust|beliefs/);
});

it("lets fear and distrust ease with time and with good turns seen", async () => {
  const { ada } = await lighthouse({ characters: [homebody, pilot], fastenings: [] });
  done(ada, { kind: "pickup", objectId: hammer });
  expect(standing(ada, KEEPER, "visitor-person-1")).toEqual({
    face: "visitor-person-1",
    fear: 0,
    distrust: 6000,
  });
  done(ada, { kind: "move", exit: "north" });
  done(ada, { kind: "move", exit: "south" });
  expect(standing(ada, KEEPER, "visitor-person-1")?.distrust).toBe(5800);
  // Putting the Hammer back before the keeper is a good turn seen.
  done(ada, { kind: "drop", objectId: hammer });
  expect(standing(ada, KEEPER, "visitor-person-1")?.distrust).toBe(5800 - 100 - 2500);
  const asked = ada.characterTalk({ characterId: KEEPER });
  expect(asked.ok && asked.request.acts?.[0]).toBe("forgive");
  done(ada, { kind: "talk", characterId: KEEPER });
  expect(standing(ada, KEEPER, "visitor-person-1")).toEqual({
    face: "visitor-person-1",
    fear: 0,
    distrust: 0,
  });
});
