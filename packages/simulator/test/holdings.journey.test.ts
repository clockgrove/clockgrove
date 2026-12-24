// test-tier: 0
// test-seconds: 1
// test-claim: A game's pack deals each visitor hidden pieces from the world's recorded random stream,
//   tells others only how many, refuses an act for want of a piece to the one refused alone,
//   lets a piece be shown, passed or played so others learn only it, replays the deal
//   exactly, and a planted piece never reaches another visitor's answers, feeds, scene or a
//   character's memories
import {
  drawNamedRandomStream,
  restoreNamedRandomState,
  serializeNamedRandomState,
} from "@clockgrove/kernel";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  characterTalkPrompt,
  createPrivateGameWorld,
  createSimulatorPackPorts,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";
import { editVisitorPolicy } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const PLANTED = "PLANTED-HOLDING-9Z";
const pieces = [
  { id: "planted", name: PLANTED, description: "PLANTED-DESCRIPTION-9Z" },
  { id: "moth", name: "Moth" },
  { id: "lamp", name: "Lamp", description: "A small brass lamp card." },
  { id: "tide", name: "Tide" },
  { id: "gull", name: "Gull" },
  { id: "rope", name: "Rope" },
];
const pilot = {
  id: "beacon.pilot",
  placeId: "beacon.gallery",
  persona: "The harbour pilot, who watches the gallery.",
  speech: "Short and gruff.",
  unavailable: "The Pilot only grunts.",
};
const north = { kind: "move", exit: "north" } as const;
const up = { kind: "move", exit: "up" } as const;

async function table(holdings: object, rules: object = {}, stream?: string) {
  const source = await buildVisitorWorldSource();
  const declared = source.manifest.randomStreams[0].name as string;
  await editVisitorPolicy(source, (policy) => ({
    ...policy,
    game: {
      visitors: { maximum: 3 },
      holdings: { stream: stream ?? declared, ...holdings },
      ...rules,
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
  const definition = {
    state: seeded.value.bundle.state,
    randomState: seeded.value.bundle.randomState,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  };
  return {
    issuer,
    definition,
    stream: declared,
    world: createPrivateGameWorld(definition, issuer),
  };
}

type World = Awaited<ReturnType<typeof table>>["world"];
type Game = ReturnType<World["start"]>;

function seat(world: World, issuer: { issue(): { gameId: string; guestId: string } }) {
  const ada = world.start(issuer, { name: "Ada" });
  const join = (name: string) => {
    const joined = world.join(issuer, ada, { name });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  return [ada, join("Bo"), join("Cal")] as const;
}

const hand = (game: Game) => game.read().holding!.pieces.map(({ id }) => id);
const feed = (game: Game) => game.perceptions().map(({ perception }) => perception);

it("deals each visitor their own pieces and tells the others only how many", async () => {
  const counted = await table({ pieces, deal: 2, outside: "count" });
  const [ada, bo, cal] = seat(counted.world, counted.issuer);
  const hands = [ada, bo, cal].map(hand);
  expect(hands.map((held) => held.length)).toEqual([2, 2, 2]);
  expect(new Set(hands.flat()).size).toBe(6);
  const lamp = ada.read().holding!.pieces.find(({ id }) => id === "lamp");
  if (lamp)
    expect(lamp).toEqual({ id: "lamp", name: "Lamp", description: "A small brass lamp card." });
  expect(ada.read().holding!.others).toEqual([
    { id: "visitor-person-2", name: "Bo", count: 2 },
    { id: "visitor-person-3", name: "Cal", count: 2 },
  ]);

  // A pack that lets nothing show outside gives no counts; one naming no declared stream is refused.
  const unseen = await table({ pieces, deal: 1, outside: "nothing" });
  const [solo] = seat(unseen.world, unseen.issuer);
  expect(solo.read().holding).toEqual({ pieces: [expect.objectContaining({})] });
  await expect(table({ pieces, deal: 1, outside: "count" }, {}, "no-such-stream")).rejects.toThrow(
    "holdings stream is not declared in manifest.randomStreams",
  );
});

it("refuses an act the pack's needs rule on, telling only the one refused", async () => {
  const needs = [
    {
      when: { kind: "moved", spaceId: "beacon.gallery" },
      piece: "moth",
      refusal: "The stair wants a token.",
    },
  ];
  const ready = await table({ pieces: pieces.slice(1, 4), deal: 1, outside: "count", needs });
  const players = seat(ready.world, ready.issuer);
  const holder = players.find((game) => hand(game).includes("moth"))!;
  const [without, other] = players.filter((game) => game !== holder) as [Game, Game];
  const before = [without, other].map(feed);
  expect(without.act(north).refusal).toEqual({
    code: "needs-piece",
    reason: "The stair wants a token.",
  });
  expect(without.read().turn).toBe(0);
  // Nobody learns of the refusal, so nobody learns who lacked or held the piece.
  expect([without, other].map(feed)).toEqual(before);
  expect(JSON.stringify([other.read(), other.history(), holder.read()])).not.toMatch(/token/u);

  expect(holder.act(north).refusal).toBeUndefined();
  const handle = `visitor-person-${players.indexOf(without) + 1}`;
  expect(holder.act({ kind: "move", exit: "south" }).refusal).toBeUndefined();
  expect(holder.act({ kind: "pass", pieceId: "moth", personId: handle }).refusal).toBeUndefined();
  expect(holder.act(north).refusal).toEqual({
    code: "needs-piece",
    reason: "The stair wants a token.",
  });
  expect(without.act(north).refusal).toBeUndefined();
});

it("shows, passes and plays one piece, and the others learn only that piece", async () => {
  const ready = await table({ pieces, deal: 2, outside: "count" });
  const [ada, bo, cal] = seat(ready.world, ready.issuer);
  const [first, second] = ada.read().holding!.pieces;
  const bo2 = { id: "visitor-person-2", name: "Bo", kind: "visitor" } as const;
  const ada1 = { id: "visitor-person-1", name: "Ada", kind: "visitor" } as const;
  const since = [bo, cal].map((game) => game.perceptions().length);
  const news = (game: Game, index: number) => feed(game).slice(since[index]);

  expect(ada.act({ kind: "show", pieceId: first!.id, personId: bo2.id }).refusal).toBeUndefined();
  expect(hand(ada)).toEqual([first!.id, second!.id]);
  expect(ada.act({ kind: "pass", pieceId: second!.id, personId: bo2.id }).refusal).toBeUndefined();
  expect(hand(ada)).toEqual([first!.id]);
  expect(hand(bo)).toContain(second!.id);
  expect(cal.read().holding!.others).toEqual([
    { id: "visitor-person-1", name: "Ada", count: 1 },
    { id: "visitor-person-2", name: "Bo", count: 3 },
  ]);
  expect(ada.act({ kind: "play", pieceId: first!.id }).refusal).toBeUndefined();
  expect(hand(ada)).toEqual([]);

  const act = (text: string) => ({ kind: "act", person: ada1, text });
  expect(news(bo, 0)).toEqual([
    act(`Ada showed you the ${first!.name}.`),
    act(`Ada passed you the ${second!.name}.`),
    act(`Ada played the ${first!.name}.`),
  ]);
  expect(news(cal, 1)).toEqual([
    act("Ada showed Bo something hidden."),
    act("Ada passed Bo something hidden."),
    act(`Ada played the ${first!.name}.`),
  ]);
  // Cal learned the played piece and nothing else of Ada's or Bo's.
  const kept = [second!, ...bo.read().holding!.pieces].filter(({ id }) => id !== first!.id);
  const told = JSON.stringify([cal.read(), cal.history(), cal.perceptions(), cal.scene()]);
  for (const piece of kept) expect(told).not.toContain(piece.name);

  // A piece the visitor does not hold, another's included, is refused alike.
  const refusal = { code: "not-held", reason: "You hold no such piece." };
  expect(ada.act({ kind: "play", pieceId: first!.id }).refusal).toEqual(refusal);
  expect(ada.act({ kind: "play", pieceId: hand(bo)[0]! }).refusal).toEqual(refusal);
  expect(ada.act({ kind: "show", pieceId: "nothing", personId: bo2.id }).refusal).toEqual(refusal);
});

it("deals from the world's recorded random stream and replays the deal exactly", async () => {
  const ready = await table({ pieces, deal: 2, outside: "count" });
  const { definition, issuer, world, stream } = ready;
  const first = seat(world, issuer);
  const second = world.start(issuer);
  const journal = first[0].snapshot().journal;
  const draws = [journal[0], second.snapshot().journal[0]].map((entry) =>
    entry?.kind === "started" ? entry.deal?.draw : undefined,
  );
  expect(draws[0]).toBe(0);
  // The first game starts where the world's recorded stream stands.
  const recorded = restoreNamedRandomState(definition.randomState)[stream]!;
  expect(journal[0]).toMatchObject({ deal: { draw: 0, state: recorded.state.map(String) } });
  expect(draws[1]).toBeGreaterThan(0);

  // The same recorded state deals the same games; one advanced to the second game's draw deals it first.
  const again = createPrivateGameWorld(definition, issuer);
  expect(seat(again, issuer).map(hand)).toEqual(first.map(hand));
  let state = restoreNamedRandomState(definition.randomState);
  for (let n = 0; n < draws[1]!; n++) state = drawNamedRandomStream(state, stream).randomState;
  const advanced = { ...definition, randomState: serializeNamedRandomState(state) };
  expect(hand(createPrivateGameWorld(advanced, issuer).start(issuer))).toEqual(hand(second));

  // Replay and resume rebuild every hand; a journal naming another draw is refused.
  first[0].act({ kind: "pass", pieceId: hand(first[0])[0]!, personId: "visitor-person-2" });
  const played = first[0].snapshot();
  expect(world.replay(played.journal)).toEqual(played);
  const resumed = world.resume(issuer, played.journal);
  expect(["guest-1", "guest-2", "guest-3"].map((id) => hand(resumed.visitor(id)!))).toEqual(
    first.map(hand),
  );
  // A deal the stream never stood at is refused, such as the second game's words at the first's draw.
  const later = second.snapshot().journal[0];
  const words = later?.kind === "started" ? later.deal?.state : undefined;
  const forgeries = [
    { draw: 1 },
    { draw: 0, state: ["0", "0", "0", "0"] },
    { draw: 0, state: words },
  ];
  for (const deal of forgeries) {
    const forged = [{ ...played.journal[0]!, deal }, ...played.journal.slice(1)];
    expect(() => world.replay(forged as never)).toThrow("Inconsistent game journal");
  }
  // A journal whose start lost its deal is refused without spending a shuffle.
  const fresh = createPrivateGameWorld(definition, issuer);
  const { deal: _deal, ...undealt } = played.journal[0] as { deal?: unknown };
  expect(() => fresh.replay([undealt, ...played.journal.slice(1)] as never)).toThrow(
    "Inconsistent game journal",
  );
  expect(fresh.dealt()).toMatchObject({ draw: 0 });

  // A world opened again from where its dealing stood never deals a game twice; nor does one that
  // resumed a game first.
  const reopened = createPrivateGameWorld(definition, issuer, { dealt: world.dealt()! });
  const third = reopened.start(issuer).snapshot().journal[0];
  expect(third).toMatchObject({ deal: world.dealt() });
  fresh.resume(issuer, played.journal);
  expect(fresh.start(issuer).snapshot().journal[0]).toMatchObject({ deal: { draw: draws[1] } });
  expect(() =>
    createPrivateGameWorld(definition, issuer, { dealt: { draw: 3, state: words! } }),
  ).toThrow("The kept dealing position is not on the world's recorded stream");
  const { randomState: _recorded, ...unrecorded } = definition;
  expect(() => createPrivateGameWorld(unrecorded, issuer)).toThrow(
    "A game with holdings deals from the world's recorded random state",
  );
  // A visitor's own history never says where the shuffle began.
  expect(JSON.stringify(first[0].history())).not.toContain("deal");
});

it("never shows a planted holding in another visitor's answers, feeds, scene or a character's memories", async () => {
  const needs = [
    {
      when: { kind: "moved", spaceId: "beacon.tower" },
      piece: "planted",
      refusal: "The lamp room is shut.",
    },
  ];
  const ready = await table({ pieces, deal: 2, outside: "count", needs }, { characters: [pilot] });
  const players = seat(ready.world, ready.issuer);
  const holder = players.find((game) => hand(game).includes("planted"))!;
  const others = players.filter((game) => game !== holder);
  const handle = (game: Game) => `visitor-person-${players.indexOf(game) + 1}`;
  const spare = hand(holder).find((id) => id !== "planted")!;
  const answers: unknown[] = [];
  // Only the other visitors' answers are searched; the holder's own answers show the piece.
  const play = (game: Game, action: Parameters<Game["act"]>[0]) => {
    const answer = game.act(action);
    if (game !== holder) answers.push(answer);
  };

  // Everyone climbs to the pilot; the holder shows, passes and plays around the planted piece.
  for (const game of players) play(game, north);
  play(holder, { kind: "show", pieceId: spare, personId: handle(others[0]!) });
  play(holder, { kind: "say", text: "Watch this." });
  play(holder, { kind: "show", pieceId: "planted", personId: "visitor-person-9" });
  play(holder, { kind: "pass", pieceId: spare, personId: handle(others[1]!) });
  for (const game of others) play(game, up);
  play(holder, up);
  play(holder, { kind: "move", exit: "down" });
  play(holder, { kind: "talk", characterId: pilot.id });
  for (const game of others) {
    answers.push(game.read(), game.history(), game.perceptions(), game.scene());
    answers.push(game.availableActions(), game.why(), game.whySounds(), game.hint());
    const talk = game.characterTalk({ characterId: pilot.id, topic: "What did you see?" });
    if (!talk.ok) throw new Error(talk.refusal.reason);
    answers.push(talk.request, characterTalkPrompt(talk.request));
  }
  const memory = holder.characterTalk({ characterId: pilot.id });
  if (!memory.ok) throw new Error(memory.refusal.reason);
  expect(
    memory.request.memories.some((line) => line.includes("show someone something hidden")),
  ).toBe(true);
  answers.push(
    memory.request,
    holder.feedFor!({ personaId: pilot.id as never, spaceId: pilot.placeId as never }),
  );

  const seen = JSON.stringify(answers);
  expect(seen).not.toMatch(/PLANTED|planted/u);
  // The search sees the holder's own answer, so a leak would be caught.
  expect(JSON.stringify(holder.read())).toContain(PLANTED);
});
