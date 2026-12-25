import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type GameAnswer,
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
import { explore } from "../src/walkthrough.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
type Policy = ReturnType<typeof parseVisitorPolicy>;
type Way = NonNullable<Policy["spaces"][number]["exits"][number]["way"]>;

const chest = decodeOpaqueId("beacon.chest", "ObjectId");
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const chair = decodeOpaqueId("beacon.chair", "ObjectId");
const ADA = "visitor-person-1";
const BO = "visitor-person-2";
const CAL = "visitor-person-3";
const pilot = "beacon.pilot";

/**
 * The lighthouse as a carrying game for two: a chest that takes two to lift in the hall, a door
 * north to the gallery and a stair up from there, with the ways `ways` names by space and exit.
 */
async function lighthouse(
  ways: Record<string, Way> = {},
  characters: readonly object[] = [],
  /**
   * `cal`: a third visitor joins; `closed`: the oil store keeps its denyEntry; `edit`: more;
   * `armful`: the hammer takes both hands; `moved`: things set in other places at the start;
   * `weights`: a thing's mass and size in place of the ones here.
   */
  options: {
    cal?: true;
    closed?: true;
    armful?: true;
    edit?: (policy: Policy) => Policy;
    moved?: Record<string, string>;
    weights?: Record<string, readonly [number, string]>;
  } = {},
) {
  const { edit = (policy) => policy } = options;
  const source = await lighthouseSource(
    (policy): Policy =>
      edit({
        ...policy,
        carrying: true,
        game: {
          visitors: { maximum: options.cal ? 3 : 2 },
          ...(characters.length && { characters }),
        } as never,
        spaces: policy.spaces.map(({ denyEntry, ...space }) => ({
          ...space,
          ...(options.closed && denyEntry !== undefined && { denyEntry }),
          exits: space.exits.map((exit) => {
            const way = ways[`${space.id} ${exit.name}`];
            return way ? { ...exit, way } : exit;
          }),
        })),
        mobility: {
          ...policy.mobility!,
          archetypes: policy.mobility!.archetypes.map((kind) =>
            kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" as const } : kind,
          ),
        },
      }),
  );
  const weights: Record<string, readonly [number, string]> = {
    "beacon.chest": [20000, "two-person"],
    "beacon.hammer": [1000, options.armful ? "armful" : "hand"],
    ...options.weights,
  };
  source.manifest.facts = Object.entries(weights)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([subject, [mass, size]]) => [
      [subject, "mass", mass],
      [subject, "size", size],
    ])
    .map(([subject, fact, value]) => ({
      subject,
      fact,
      status: "confirmed",
      value,
    }));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const path = "policies/visitors.json";
  // The pilot's kind has one hand.
  const seededState = seeded.value.bundle.state;
  const state = {
    ...seededState,
    entities: seededState.entities.map((entity) => {
      const to = options.moved?.[entity.objectId];
      return to ? { ...entity, spaceId: decodeOpaqueId(to, "SpaceId") } : entity;
    }),
  };
  const kind = state.entities
    .find(({ objectId }) => objectId === pilot)!
    .archetypeId.split("@")[0]!;
  const policy = {
    ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
    spaceDefinitions: validated.value.spaces,
    facts: [
      ...validated.value.facts!,
      {
        subject: kind,
        fact: "hands" as const,
        status: "confirmed" as const,
        value: 1,
      },
    ],
  };
  let serial = 0;
  const issuer = {
    issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }),
  };
  const world = createPrivateGameWorld({ state, policy }, issuer);
  const first = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, first, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const third = options.cal ? world.join(issuer, first, { name: "Cal" }) : undefined;
  if (third && !third.ok) throw new Error(third.refusal.reason);
  const cal = third?.ok ? player(third.session) : undefined;
  return {
    ada: player(first),
    bo: player(joined.session),
    cal: cal!,
    world,
    issuer,
    policy,
  };
}

function player(session: PlayableGameSession) {
  return {
    session,
    act: (action: GameAction) => session.act(action),
    look: () => session.read(),
    where: () => {
      const { look } = session.read();
      return look.ok ? look.name : undefined;
    },
    holds: () => session.read().inventory.map(({ name }) => name),
    sees: (answer: GameAnswer = session.read()) =>
      answer.look.ok ? answer.look.entities.map(({ name }) => name) : [],
    feed: () =>
      session.perceptions().map(({ perception }) => ("text" in perception ? perception.text : "")),
  };
}

it("a lift too heavy for one is offered to another; on their yes they carry it as one until either lets go", async () => {
  const { ada, bo, world, issuer } = await lighthouse({
    "beacon.gallery up": { climb: true },
  });
  // Alone the chest is too much, and the refusal names who is there to help.
  expect(ada.act({ kind: "pickup", objectId: chest }).refusal).toEqual({
    code: "too-much",
    reason:
      "The chest is too much for you to carry: it needs more hands than you have. You could ask Bo to help lift it.",
  });
  // The offer changes nothing until Bo answers: the chest still lies in the hall.
  const offered = ada.act({ kind: "lift", objectId: chest, personId: BO });
  expect(offered.refusal).toBeUndefined();
  expect(offered.together).toEqual([
    {
      kind: "asking",
      person: { id: BO, name: "Bo", kind: "visitor" },
      help: "lift",
      objectId: chest,
      text: "You asked Bo to help lift the Chest.",
    },
  ]);
  expect(ada.holds()).toEqual([]);
  expect(bo.sees()).toContain("Chest");
  expect(bo.feed().at(-1)).toBe("Ada asks you to help lift the Chest. You can accept or decline.");
  expect(bo.look().together).toEqual([
    {
      kind: "asked",
      person: { id: ADA, name: "Ada", kind: "visitor" },
      help: "lift",
      objectId: chest,
      text: "Ada asks you to help lift the Chest.",
    },
  ]);

  // Bo says yes: they lift it between them, each bearing half, and it is easy for both.
  const accepted = bo.act({
    kind: "accept",
    personId: ADA,
    help: "lift",
    objectId: chest,
  });
  expect(accepted.refusal).toBeUndefined();
  expect(accepted.together?.map(({ text }) => text)).toEqual(["You carry the Chest with Ada."]);
  expect(accepted.load?.band).toBe("easy");
  expect(ada.holds()).toEqual(["Chest"]);
  expect(ada.look().load?.band).toBe("easy");
  expect(ada.feed().at(-1)).toBe("Bo said yes to your ask.");

  // They move as one: Ada through the door north, then Bo up the stair, each taking the other.
  expect(ada.act({ kind: "move", exit: "north" }).look).toMatchObject({
    name: "Chart gallery",
  });
  expect(bo.where()).toBe("Chart gallery");
  expect(bo.feed().at(-1)).toBe("Ada carried the Chest through the way north with you.");
  expect(bo.act({ kind: "move", exit: "up" }).look).toMatchObject({
    name: "Lantern room",
  });
  expect(ada.where()).toBe("Lantern room");
  expect(ada.holds()).toEqual(["Chest"]);
  expect(ada.feed().at(-1)).toBe("Bo carried the Chest through the way up with you.");

  // Bo lets go, even where nothing may be dropped: the chest is set down, and both are free.
  const released = bo.act({ kind: "let-go" });
  expect(released.refusal).toBeUndefined();
  expect(released.together).toBeUndefined();
  expect(ada.holds()).toEqual([]);
  expect(ada.sees()).toContain("Chest");
  expect(ada.feed().at(-1)).toBe("Bo let go of the Chest, and it is set down.");
  expect(ada.act({ kind: "move", exit: "down" }).refusal).toBeUndefined();
  expect(bo.where()).toBe("Lantern room");
  expect(bo.act({ kind: "let-go" }).refusal).toEqual({
    code: "not-together",
    reason: "You are not doing anything with anyone.",
  });
  // The journal replays to the same game.
  expect(world.resume(issuer, ada.session.snapshot().journal).read()).toEqual(ada.look());
});

it("names who left a photograph two bore or one held: whoever went away or let go", async () => {
  const media = { kind: "photograph", description: "Two moons." } as const;
  const borne = async (help: "lift" | "hold", more: { cal?: true } = {}) => {
    const thing = help === "lift" ? chest : hammer;
    const game = await lighthouse({}, [], {
      ...more,
      edit: (policy) => ({
        ...policy,
        entities: policy.entities.map((item) => (item.id === thing ? { ...item, media } : item)),
      }),
    });
    if (help === "hold") game.ada.act({ kind: "pickup", objectId: thing });
    game.ada.act({ kind: help, objectId: thing, personId: BO });
    const accepted = game.bo.act({ kind: "accept", personId: ADA, help, objectId: thing });
    expect(accepted.refusal).toBeUndefined();
    return { ...game, left: (who: typeof game.ada) => who.session.whoLeft?.(thing) };
  };
  // Bo said yes, but it is Ada who had it, and she goes.
  const first = await borne("lift");
  first.ada.session.leave();
  expect(first.left(first.bo)).toMatchObject({ by: { id: ADA, name: "Ada" }, turn: 2 });
  // Either one's going sets it down, and so does letting go.
  const second = await borne("lift");
  second.bo.session.leave();
  expect(second.left(second.ada)).toMatchObject({ by: { id: BO, name: "Bo" }, turn: 2 });
  const third = await borne("lift");
  third.bo.act({ kind: "let-go" });
  expect(third.left(third.ada)).toMatchObject({ by: { id: BO, name: "Bo" }, turn: 3 });
  const held = await borne("hold");
  held.bo.session.leave();
  expect(held.left(held.ada)).toMatchObject({ by: { id: BO, name: "Bo" }, turn: 3 });
  const { journal } = held.ada.session.snapshot();
  expect(held.world.replay(journal)).toEqual(held.ada.session.snapshot());
  // Bo gives it back to Ada, who goes with it before anyone acts again: she left it, not Bo. Too
  // far apart to give back, it is Bo who set it down, though Ada goes at once.
  for (const apart of [false, true]) {
    const back = await borne("hold", { cal: true });
    if (apart) expect(back.ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
    expect(back.bo.act({ kind: "let-go" }).refusal).toBeUndefined();
    back.ada.session.leave();
    const by = apart ? { id: BO, name: "Bo" } : { id: ADA, name: "Ada" };
    expect(back.left(back.cal!)).toMatchObject({ by });
  }
});

it("names who left a photograph a character held or bore for them", async () => {
  const media = { kind: "photograph", description: "Two moons." } as const;
  const character = {
    id: pilot,
    placeId: "beacon.gallery",
    persona: "The harbour pilot, who watches the gallery.",
    speech: "Short and gruff.",
    unavailable: "The Pilot only grunts.",
  };
  // Bo brings the photograph to the gallery, where Ada waits, by turn 3.
  const gallery = async () => {
    const game = await lighthouse({}, [character], {
      edit: (policy) => ({
        ...policy,
        entities: policy.entities.map((item) => (item.id === hammer ? { ...item, media } : item)),
      }),
    });
    const did = (who: typeof game.ada, action: GameAction) =>
      expect(who.act(action).refusal).toBeUndefined();
    did(game.ada, { kind: "move", exit: "north" });
    did(game.bo, { kind: "pickup", objectId: hammer });
    did(game.bo, { kind: "move", exit: "north" });
    return { ...game, did, left: () => game.ada.session.whoLeft?.(hammer) };
  };
  const byBo = { by: { id: BO, name: "Bo" } };
  // The Pilot holds it for Bo, Ada acts, and Bo goes away.
  const held = await gallery();
  held.did(held.bo, { kind: "hold", objectId: hammer, personId: pilot });
  held.did(held.ada, { kind: "say", text: "Good night." });
  held.bo.session.leave();
  expect(held.left()).toMatchObject({ ...byBo, turn: 5 });
  // Bo lets go of it from another room, so the Pilot sets it down.
  const apart = await gallery();
  apart.did(apart.bo, { kind: "hold", objectId: hammer, personId: pilot });
  apart.did(apart.bo, { kind: "move", exit: "south" });
  apart.did(apart.bo, { kind: "let-go" });
  expect(apart.left()).toMatchObject({ ...byBo, turn: 6 });
  // Ada puts it down last, and Bo lifts it with the Pilot: letting go, or going away at once, leaves it.
  const lifted = async () => {
    const game = await gallery();
    game.did(game.bo, { kind: "drop", objectId: hammer });
    game.did(game.ada, { kind: "pickup", objectId: hammer });
    game.did(game.ada, { kind: "drop", objectId: hammer });
    expect(game.left()).toMatchObject({ by: { id: ADA }, turn: 6 });
    game.did(game.bo, { kind: "lift", objectId: hammer, personId: pilot });
    return game;
  };
  const loosed = await lifted();
  loosed.did(loosed.bo, { kind: "let-go" });
  expect(loosed.left()).toMatchObject({ ...byBo, turn: 8 });
  const gone = await lifted();
  gone.bo.session.leave();
  expect(gone.left()).toMatchObject({ ...byBo, turn: 7 });
});

it("nothing touches another's body or hands without their yes; holding frees the hands", async () => {
  const { ada, bo } = await lighthouse();
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  // Bo cannot accept what nobody asked, and a no leaves everything as it was.
  expect(bo.act({ kind: "accept", personId: ADA, help: "hold", objectId: hammer }).refusal).toEqual(
    {
      code: "not-asked",
      reason: "Ada has not asked you for anything.",
    },
  );
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(bo.holds()).toEqual([]);
  expect(bo.act({ kind: "decline", personId: ADA }).refusal).toBeUndefined();
  expect(ada.feed().at(-1)).toBe("Bo said no to your ask.");
  expect(ada.holds()).toEqual(["Hammer"]);
  expect(bo.holds()).toEqual([]);
  expect(ada.look().together).toBeUndefined();

  // An ask lapses when one of them walks away; Bo coming back cannot accept it.
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  expect(ada.look().together).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "south" }).refusal).toBeUndefined();
  expect(
    bo.act({ kind: "accept", personId: ADA, help: "hold", objectId: hammer }).refusal?.code,
  ).toBe("not-asked");

  // On Bo's yes he holds the hammer for her, and her hands are free; when she lets go it is hers.
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(
    bo.act({ kind: "accept", personId: ADA, help: "hold", objectId: hammer }).together?.[0]?.text,
  ).toBe("You hold the Hammer for Ada.");
  expect(bo.holds()).toEqual(["Hammer"]);
  expect(ada.holds()).toEqual([]);
  expect(ada.look().together?.[0]?.text).toBe("Bo holds the Hammer for you.");
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(ada.holds()).toEqual(["Hammer"]);
  expect(bo.feed().at(-1)).toBe("Ada took the Hammer back.");
});

it("a leg up adds one person's reach to another's, and a steadied way holds still", async () => {
  const high = await lighthouse({ "beacon.hall east": { high: true } });
  expect(high.ada.act({ kind: "move", exit: "east" }).refusal).toEqual({
    code: "out-of-reach",
    reason: "The way east is out of your reach alone. You could ask someone here for a leg up.",
  });
  // A helper with full hands cannot give one.
  expect(high.bo.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(high.ada.act({ kind: "leg-up", exit: "east", personId: BO }).refusal).toEqual({
    code: "cannot-help",
    reason:
      "Since you last looked, Bo changed something here. Bo needs both hands free to give a leg up.",
  });
  expect(high.bo.act({ kind: "drop", objectId: hammer }).refusal).toBeUndefined();
  expect(high.ada.act({ kind: "leg-up", exit: "east", personId: BO }).refusal).toBeUndefined();
  expect(high.ada.where()).toBe("Lighthouse hall");
  expect(
    high.bo.act({ kind: "accept", personId: ADA, help: "leg-up", exit: "east" }).refusal,
  ).toBeUndefined();
  expect(high.ada.where()).toBe("Oil store");
  expect(high.bo.where()).toBe("Lighthouse hall");
  expect(high.ada.feed().at(-1)).toBe("Bo gave you a leg up east.");
  // The way back is one person's to take.
  expect(high.ada.act({ kind: "move", exit: "west" }).refusal).toBeUndefined();

  const steady = await lighthouse({ "beacon.hall east": { steady: true } });
  expect(steady.ada.act({ kind: "move", exit: "east" }).refusal?.code).toBe("unsteady");
  expect(steady.ada.act({ kind: "steady", exit: "east", personId: BO }).refusal).toBeUndefined();
  expect(
    steady.bo.act({
      kind: "accept",
      personId: ADA,
      help: "steady",
      exit: "east",
    }).together?.[0]?.text,
  ).toBe("You steady the way east for Ada.");
  expect(steady.ada.act({ kind: "move", exit: "east" }).look).toMatchObject({
    name: "Oil store",
  });
  // Bo walking away stops steadying it.
  expect(steady.bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  expect(steady.bo.look().together).toBeUndefined();
});

it("a character helps by the same rules, and refuses for its own reason", async () => {
  const character = {
    id: pilot,
    placeId: "beacon.gallery",
    persona: "The harbour pilot, who watches the gallery.",
    speech: "Short and gruff.",
    unavailable: "The Pilot only grunts.",
    declines: { help: ["leg-up"], line: "My back is not what it was." },
  };
  const { ada, bo } = await lighthouse({ "beacon.gallery up": { steady: true } }, [character]);
  expect(ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  expect(ada.act({ kind: "move", exit: "up" }).refusal?.code).toBe("unsteady");
  // Its own reason, said when asked.
  expect(ada.act({ kind: "leg-up", exit: "up", personId: pilot }).refusal).toEqual({
    code: "declined",
    reason: "The Pilot will not: My back is not what it was.",
  });
  // Asked to hold a thing, it takes it into its one hand at once, as a visitor would on a yes.
  expect(bo.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  const held = bo.act({ kind: "hold", objectId: hammer, personId: pilot });
  expect(held.refusal).toBeUndefined();
  expect(held.inventory).toEqual([]);
  expect(held.together?.[0]?.text).toBe("The Pilot holds the Hammer for you.");
  // With its one hand full it cannot steady the stair: the body rule a visitor's follows.
  expect(ada.act({ kind: "steady", exit: "up", personId: pilot }).refusal).toMatchObject({
    code: "cannot-help",
    reason: expect.stringMatching(/The Pilot has no hand free\./u),
  });
  expect(bo.act({ kind: "let-go" }).inventory.map(({ name }) => name)).toEqual(["Hammer"]);
  const steadied = ada.act({ kind: "steady", exit: "up", personId: pilot });
  expect(steadied.refusal).toBeUndefined();
  expect(steadied.together?.[0]?.text).toBe("The Pilot steadies the way up for you.");
  expect(ada.act({ kind: "move", exit: "up" }).look).toMatchObject({
    name: "Lantern room",
  });
  // Its one hand stays on the stair while it steadies it: it takes nothing more until Ada lets go.
  const busy = {
    code: "cannot-help",
    reason: expect.stringMatching(/The Pilot has no hand free\./u),
  };
  expect(bo.act({ kind: "hold", objectId: hammer, personId: pilot }).refusal).toMatchObject(busy);
  expect(bo.act({ kind: "drop", objectId: hammer }).refusal).toBeUndefined();
  expect(bo.act({ kind: "lift", objectId: hammer, personId: pilot }).refusal).toMatchObject(busy);
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  // It lifts with Bo, but keeps to its place, so Bo lets go to leave.
  expect(bo.act({ kind: "lift", objectId: hammer, personId: pilot }).together?.[0]?.text).toBe(
    "You carry the Hammer with the Pilot.",
  );
  expect(bo.act({ kind: "move", exit: "south" }).refusal).toEqual({
    code: "stays",
    reason: "The Pilot will not leave this place. You could let go first.",
  });
  expect(bo.act({ kind: "let-go" }).inventory).toEqual([]);
  expect(bo.act({ kind: "move", exit: "south" }).refusal).toBeUndefined();
});

it("a way that takes two always leaves one person a way out and a way back", async () => {
  await expect(lighthouse({ "beacon.tower down": { high: true } })).rejects.toThrow(
    "a high or steady way needs a way out and a way back that one person can take alone",
  );
});

it("a friend leaving or removed mid-lift leaves the chest set down and nobody stuck", async () => {
  for (const parting of ["leave", "remove"] as const) {
    const { ada, bo, world, issuer } = await lighthouse();
    expect(ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal).toBeUndefined();
    expect(
      bo.act({ kind: "accept", personId: ADA, help: "lift", objectId: chest }).refusal,
    ).toBeUndefined();
    expect(ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
    if (parting === "leave") bo.session.leave();
    else ada.session.remove(bo.look().guestId);
    expect(ada.holds()).toEqual([]);
    expect(ada.sees()).toContain("Chest");
    expect(ada.look().together).toBeUndefined();
    expect(ada.feed().at(-1)).toBe("Bo left: the Chest is set down.");
    expect(ada.act({ kind: "move", exit: "south" }).refusal).toBeUndefined();
    // The journal replays to the same game.
    const again = world.resume(issuer, ada.session.snapshot().journal);
    expect(again.read()).toEqual(ada.look());
  }
});

const liftChest = {
  kind: "accept",
  personId: ADA,
  help: "lift",
  objectId: chest,
} as const;

it("what two carry stays theirs: no one calls it back, and no gift lands in full hands", async () => {
  const { ada, bo, cal } = await lighthouse({}, [], { cal: true });
  expect(ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal).toBeUndefined();
  expect(bo.act(liftChest).refusal).toBeUndefined();
  // Bo's hands are both on the chest: Cal's hammer would be too much, as Bo's own pickup would be.
  expect(cal.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(cal.act({ kind: "give", objectId: hammer, characterId: BO }).refusal?.code).toBe(
    "too-much",
  );
  expect(cal.act({ kind: "drop", objectId: hammer }).refusal).toBeUndefined();
  expect(ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  // Cal, at the entry, cannot call the chest back out of their hands.
  expect(cal.act({ kind: "recall", objectId: chest }).refusal).toEqual({
    code: "unavailable",
    reason: "That is in someone's hands with another. It cannot be called back now.",
  });
  expect(ada.holds()).toEqual(["Chest"]);
  expect(bo.look().together?.[0]?.text).toBe("You carry the Chest with Ada.");
});

it("a yes binds to the ask Bo was shown: a changed ask is not agreed to", async () => {
  const { ada, bo } = await lighthouse({
    "beacon.hall east": { steady: true },
  });
  expect(ada.act({ kind: "steady", exit: "east", personId: BO }).refusal).toBeUndefined();
  // Before Bo answers, Ada asks for a lift instead; Bo's yes to the steadied way moves nothing.
  expect(ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal).toBeUndefined();
  expect(bo.act({ kind: "accept", personId: ADA, help: "steady", exit: "east" }).refusal).toEqual({
    code: "not-asked",
    reason:
      "Since you last looked, Ada changed something here. Ada asks you to help lift the Chest now. You could answer that.",
  });
  expect(ada.holds()).toEqual([]);
  expect(bo.look().together?.[0]).toMatchObject({
    kind: "asked",
    help: "lift",
    objectId: chest,
  });
});

it("whoever goes through a way cannot stay to steady it, and a way bears all that crosses", async () => {
  const steady = await lighthouse({ "beacon.hall east": { steady: true } });
  expect(steady.ada.act({ kind: "steady", exit: "east", personId: BO }).refusal).toBeUndefined();
  expect(
    steady.bo.act({
      kind: "accept",
      personId: ADA,
      help: "steady",
      exit: "east",
    }).refusal,
  ).toBeUndefined();
  // Bo steadies with one hand and lifts the hammer with Ada with the other.
  expect(steady.ada.act({ kind: "lift", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(
    steady.bo.act({
      kind: "accept",
      personId: ADA,
      help: "lift",
      objectId: hammer,
    }).refusal,
  ).toBeUndefined();
  expect(steady.ada.act({ kind: "move", exit: "east" }).refusal?.code).toBe("unsteady");
  expect(steady.ada.where()).toBe("Lighthouse hall");

  // The chest weighs 20 kg: a way that bears 15 kg will not take the two of them with it.
  const weak = await lighthouse({ "beacon.hall north": { bears: 15000 } });
  expect(weak.ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal).toBeUndefined();
  expect(weak.bo.act(liftChest).refusal).toBeUndefined();
  expect(weak.ada.act({ kind: "move", exit: "north" }).refusal?.code).toBe("too-heavy-for-way");
  expect(weak.bo.where()).toBe("Lighthouse hall");
});

it("holding a thing changes hands under the pack's give rules", async () => {
  const { ada, bo } = await lighthouse({}, [], {
    edit: (policy) => ({
      ...policy,
      mobility: {
        ...policy.mobility!,
        bindings: policy.mobility!.bindings.map((binding) =>
          binding.scopeType === "world"
            ? { ...binding, rules: { ...binding.rules, give: "deny" as const } }
            : binding,
        ),
      },
    }),
  });
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal?.code).toBe(
    "policy-denied",
  );
  expect(bo.holds()).toEqual([]);
});

it("a visitor leaving sets down what a character holds for them", async () => {
  const character = {
    id: pilot,
    placeId: "beacon.gallery",
    persona: "The harbour pilot, who watches the gallery.",
    speech: "Short and gruff.",
    unavailable: "The Pilot only grunts.",
  };
  const { ada, bo } = await lighthouse({}, [character]);
  expect(bo.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  expect(bo.act({ kind: "hold", objectId: hammer, personId: pilot }).refusal).toBeUndefined();
  expect(ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  bo.session.leave();
  expect(ada.sees()).toContain("Hammer");
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(ada.holds()).toEqual(["Hammer"]);
});

it("the way out one person takes alone must lead somewhere that lets them in", async () => {
  await expect(
    lighthouse({ "beacon.hall north": { high: true } }, [], { closed: true }),
  ).rejects.toThrow(
    "a high or steady way needs a way out and a way back that one person can take alone",
  );
});

it("a thing an onlooker never found is something in their feed", async () => {
  const { ada, bo, cal } = await lighthouse({}, [], {
    cal: true,
    edit: (policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === "beacon.chest" ? { ...item, discoverBy: "touch" as const } : item,
      ),
    }),
  });
  expect(ada.act({ kind: "touch" }).refusal).toBeUndefined();
  expect(bo.act({ kind: "touch" }).refusal).toBeUndefined();
  // A found thing goes by the handle the world issued each finder.
  const handle = (who: typeof ada) => {
    const { look } = who.look();
    const found = look.ok && look.entities.find(({ name }) => name === "Chest");
    return decodeOpaqueId(found ? found.id : "", "ObjectId");
  };
  expect(ada.act({ kind: "lift", objectId: handle(ada), personId: BO }).refusal).toBeUndefined();
  expect(cal.feed().at(-1)).toBe("Ada asked Bo to help lift something.");
  expect(bo.feed().at(-1)).toBe("Ada asks you to help lift the Chest. You can accept or decline.");
  // Bo answers with the handle his together line gives.
  const [asked] = bo.look().together ?? [];
  expect(asked?.objectId).toBe(handle(bo));
  expect(
    bo.act({
      kind: "accept",
      personId: ADA,
      help: "lift",
      objectId: handle(bo),
    }).refusal,
  ).toBeUndefined();
  expect(cal.feed().at(-1)).toBe("Bo said yes to Ada.");
  // Cal, asked in turn, is told of something, by the ask's own handle, and agrees to it so.
  expect(bo.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(ada.act({ kind: "lift", objectId: handle(ada), personId: CAL }).refusal).toBeUndefined();
  const [unfound] = cal.look().together ?? [];
  expect(unfound).toEqual({
    kind: "asked",
    person: { id: ADA, name: "Ada", kind: "visitor" },
    help: "lift",
    objectId: expect.stringMatching(/^ask-\d+$/u),
    text: "Ada asks you to help lift something.",
  });
  expect(cal.act({ kind: "accept", personId: ADA, help: "lift" }).refusal?.code).toBe("not-asked");
  const yes = cal.act({
    kind: "accept",
    personId: ADA,
    help: "lift",
    objectId: decodeOpaqueId(unfound!.objectId, "ObjectId"),
  });
  expect(yes.refusal).toBeUndefined();
  expect(yes.together?.map(({ text }) => text)).toEqual(["You carry something with Ada."]);
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(cal.feed().at(-1)).toBe("Ada let go of something, and it is set down.");
});

it("a gift to another visitor waits for their yes, and is declined or lapses without one", async () => {
  const { ada, bo, cal, world, issuer } = await lighthouse({}, [], {
    cal: true,
  });
  const give = { kind: "give", objectId: hammer, characterId: BO } as const;
  const yes = {
    kind: "accept",
    personId: CAL,
    help: "give",
    objectId: hammer,
  } as const;
  expect(cal.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  // Until Bo accepts, Cal holds the hammer and Bo's hands are as they were.
  expect(cal.act(give).refusal).toBeUndefined();
  expect(cal.holds()).toEqual(["Hammer"]);
  expect(bo.holds()).toEqual([]);
  expect(bo.feed().at(-1)).toBe("Cal offers you the Hammer. You can accept or decline.");
  expect(ada.feed().at(-1)).toBe("Cal offered the Hammer to Bo.");
  expect(bo.look().together).toEqual([
    {
      kind: "asked",
      person: { id: CAL, name: "Cal", kind: "visitor" },
      help: "give",
      objectId: hammer,
      text: "Cal asks you to take the Hammer as a gift.",
    },
  ]);
  // Once Bo accepts, Bo holds it.
  expect(bo.act(yes).refusal).toBeUndefined();
  expect(bo.holds()).toEqual(["Hammer"]);
  expect(cal.holds()).toEqual([]);
  expect(cal.feed().at(-1)).toBe("Bo said yes, and took the Hammer from you.");
  expect(ada.feed().at(-1)).toBe("Bo said yes to Cal, and took the Hammer.");

  // A second gift is declined, and stays with Cal.
  expect(bo.act({ kind: "drop", objectId: hammer }).refusal).toBeUndefined();
  expect(cal.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(cal.act(give).refusal).toBeUndefined();
  expect(bo.act({ kind: "decline", personId: CAL }).refusal).toBeUndefined();
  expect(bo.act(yes).refusal?.code).toBe("not-asked");
  expect([cal.holds(), bo.holds()]).toEqual([["Hammer"], []]);

  // A third lapses when Bo walks away, and a fourth when Cal no longer holds the hammer.
  expect(cal.act(give).refusal).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "south" }).refusal).toBeUndefined();
  expect(bo.act(yes).refusal?.code).toBe("not-asked");
  expect(cal.act(give).refusal).toBeUndefined();
  expect(cal.act({ kind: "drop", objectId: hammer }).refusal).toBeUndefined();
  expect(bo.look().together).toBeUndefined();
  expect(bo.act(yes).refusal?.code).toBe("not-asked");
  expect(bo.holds()).toEqual([]);
  const resumed = world.resume(issuer, bo.session.snapshot().journal).visitor("guest-2")!;
  expect(resumed.read()).toEqual(bo.look());
});

it("a gift of a thing the other never found binds to that offer, names nothing, and is theirs to set down", async () => {
  const { ada, bo } = await lighthouse({}, [], {
    armful: true,
    edit: (policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === "beacon.hammer" ? { ...item, discoverBy: "touch" as const } : item,
      ),
    }),
  });
  expect(ada.act({ kind: "touch" }).refusal).toBeUndefined();
  const { look } = ada.look();
  const found = look.ok ? look.entities.find(({ name }) => name === "Hammer") : undefined;
  const mine = decodeOpaqueId(found?.id ?? "", "ObjectId");
  expect(ada.act({ kind: "pickup", objectId: mine }).refusal).toBeUndefined();
  const give = { kind: "give", objectId: mine, characterId: BO } as const;
  expect(ada.act(give).refusal).toBeUndefined();
  expect(bo.feed().at(-1)).toBe("Ada offers you something. You can accept or decline.");
  const first = bo.look().together?.[0]?.objectId;
  expect(first).toMatch(/^ask-\d+$/u);
  const yes = (objectId: string) =>
    bo.act({
      kind: "accept",
      personId: ADA,
      help: "give",
      objectId: decodeOpaqueId(objectId, "ObjectId"),
    });
  // Offered again, it is another ask: the yes to the first is not a yes to it.
  expect(ada.act(give).refusal).toBeUndefined();
  const second = bo.look().together?.[0]?.objectId;
  expect(second).not.toBe(first);
  expect(yes(first!).refusal).toMatchObject({
    code: "not-asked",
    reason: expect.stringMatching(/Ada asks you to take something as a gift now\./u),
  });
  expect(bo.act({ kind: "accept", personId: ADA, help: "give" }).refusal?.code).toBe("not-asked");
  // With his hands full the yes is refused, without naming what he never found.
  expect(bo.act({ kind: "pickup", objectId: chair }).refusal).toBeUndefined();
  expect(yes(second!).refusal?.reason).toBe("You cannot take it from Ada now.");
  expect(bo.act({ kind: "drop", objectId: chair }).refusal).toBeUndefined();
  // Taken, it is in his hands as a thing he knows, and he can set it down.
  expect(yes(second!).refusal).toBeUndefined();
  expect(bo.holds()).toEqual(["Hammer"]);
  const held = decodeOpaqueId(bo.look().inventory[0]!.id, "ObjectId");
  expect(bo.act({ kind: "drop", objectId: held }).refusal).toBeUndefined();
  expect(bo.holds()).toEqual([]);
});

it("a thing borne together is not given away while it is borne", async () => {
  const { ada, bo } = await lighthouse();
  const lift = {
    kind: "accept",
    personId: ADA,
    help: "lift",
    objectId: chest,
  } as const;
  expect(ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal).toBeUndefined();
  expect(bo.act(lift).refusal).toBeUndefined();
  expect(ada.act({ kind: "give", objectId: chest, characterId: BO }).refusal).toEqual({
    code: "busy",
    reason: "That is borne with another or held for one. It cannot change hands until they let go.",
  });
  expect(ada.holds()).toEqual(["Chest"]);
  expect(bo.look().together?.map(({ help }) => help)).toEqual(["lift"]);
});

it("a leg up from another visitor scores the crossing for the one who crossed", async () => {
  const { ada, bo } = await lighthouse({ "beacon.hall north": { high: true } }, [], {
    edit: (policy) => ({
      ...policy,
      game: {
        ...policy.game!,
        points: [{ id: "in", when: { kind: "moved", spaceId: "beacon.gallery" } }],
        win: { points: ["in"] },
      } as never,
    }),
  });
  expect(ada.act({ kind: "leg-up", exit: "north", personId: BO }).refusal).toBeUndefined();
  const helped = bo.act({
    kind: "accept",
    personId: ADA,
    help: "leg-up",
    exit: "north",
  });
  expect(helped.refusal).toBeUndefined();
  expect(ada.where()).toBe("Chart gallery");
  const { earned, outcome } = ada.session.snapshot();
  expect(earned?.map(({ id, by }) => [id, by])).toEqual([["in", "guest-1"]]);
  expect(outcome).toBe("won");
});

it("letting go returns a held thing only to free hands, and tells a partner anywhere", async () => {
  const steady = { "beacon.hall east": { steady: true } } as const;
  const { ada, bo, cal } = await lighthouse(steady, [], {
    cal: true,
    armful: true,
  });
  const holdHammer = {
    kind: "accept",
    personId: ADA,
    help: "hold",
    objectId: hammer,
  } as const;
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(bo.act(holdHammer).refusal).toBeUndefined();
  // Ada keeps one hand on the way for Cal: the armful Bo lets go of cannot come back to her.
  expect(cal.act({ kind: "steady", exit: "east", personId: ADA }).refusal).toBeUndefined();
  expect(
    ada.act({ kind: "accept", personId: CAL, help: "steady", exit: "east" }).refusal,
  ).toBeUndefined();
  expect(bo.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(ada.holds()).toEqual([]);
  expect(ada.sees()).toContain("Hammer");
  expect(ada.feed().at(-1)).toBe("Bo let go of the Hammer, and it is set down.");
  expect(ada.look().together?.map(({ text }) => text)).toEqual([
    "You steady the way east for Cal.",
  ]);

  // Bo holds it again and walks off with it; when Ada lets go, Bo is told where he stands.
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(bo.act(holdHammer).refusal).toBeUndefined();
  expect(bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(bo.holds()).toEqual([]);
  expect(bo.feed().at(-1)).toBe("Ada let go of the Hammer, and it is set down.");
});

it("the search for a win takes the help of a character there", async () => {
  const character = {
    id: pilot,
    placeId: "beacon.gallery",
    persona: "The harbour pilot, who watches the gallery.",
    speech: "Short and gruff.",
    unavailable: "The Pilot only grunts.",
  };
  const { world, issuer, policy } = await lighthouse(
    { "beacon.gallery up": { steady: true } },
    [character],
    {
      edit: (policy) => ({
        ...policy,
        game: {
          ...policy.game!,
          points: [{ id: "in", when: { kind: "moved", spaceId: "beacon.tower" } }],
          win: { points: ["in"] },
        } as never,
      }),
    },
  );
  const { winning } = explore(policy, () => world.start(issuer, { search: true }), "first-win");
  expect(winning[0]?.route).toEqual([
    { kind: "move", exit: "north" },
    { kind: "steady", exit: "up", personId: pilot },
    { kind: "move", exit: "up" },
  ]);
});

it("the search lets a turn pass to meet a helper on its rounds", async () => {
  const character = {
    id: pilot,
    placeId: "beacon.gallery",
    persona: "The harbour pilot, on their rounds.",
    speech: "Short and gruff.",
    unavailable: "The Pilot only grunts.",
    // In the hall on odd turns only, where walking east and back never finds them.
    rounds: [
      { placeId: "beacon.gallery", turns: 1 },
      { placeId: "beacon.hall", turns: 1 },
    ],
  };
  // Nothing moves and nothing is used, so nothing else takes a turn. `hidden`: a thing in the hall
  // that refuses a listen, or a touch as well.
  const route = async (hidden?: readonly string[], others: readonly object[] = []) => {
    const { world, issuer, policy } = await lighthouse(
      { "beacon.hall north": { steady: true } },
      [character, ...others],
      {
        edit: (policy) =>
          ({
            ...policy,
            entities: policy.entities.map(
              ({ toolUses: _tool, visitorUses: _use, discoverBy: _by, ...item }) =>
                hidden && item.id === "beacon.hammer" ? { ...item, discoverBy: "listen" } : item,
            ),
            ...(hidden && {
              stateConditions: [
                { entityId: "beacon.hammer", state: "found", actions: hidden, reason: "Not so." },
              ],
            }),
            mobility: {
              ...policy.mobility!,
              bindings: policy.mobility!.bindings!.map((binding) => ({
                ...binding,
                rules: { ...binding.rules, pickup: "deny" },
              })),
            },
            game: {
              ...policy.game!,
              points: [{ id: "in", when: { kind: "moved", spaceId: "beacon.gallery" } }],
              win: { points: ["in"] },
            } as never,
          }) as never,
      },
    );
    return explore(policy, () => world.start(issuer, { search: true }), "first-win").winning[0]
      ?.route;
  };
  const meet = [
    { kind: "steady", exit: "north", personId: pilot },
    { kind: "move", exit: "north" },
  ];
  expect(await route()).toEqual([{ kind: "listen" }, ...meet]);
  expect(await route(["touch"])).toEqual([{ kind: "touch" }, ...meet]);
  // One already there declines, and the hidden thing refuses both senses.
  const { rounds: _, ...stander } = character;
  const master = {
    ...stander,
    id: "beacon.master",
    placeId: "beacon.hall",
    declines: { help: ["steady"], line: "Not I." },
  };
  expect(await route(["referee"], [master])).toEqual([
    { kind: "hush", characterId: "beacon.master" },
    ...meet,
  ]);
});

it("the search tells two helpers who share a name apart", async () => {
  const master = "beacon.master";
  const keeper = (id: string) => ({
    id,
    placeId: "beacon.gallery",
    persona: "A keeper of the gallery.",
    speech: "Short and gruff.",
    unavailable: "The Keeper only grunts.",
  });
  // Either Keeper can steady the stair, but only the two-handed one can give the leg up it also
  // takes: the one-handed one steadies while the other lifts.
  const { world, issuer, policy } = await lighthouse(
    { "beacon.gallery up": { high: true, steady: true } },
    [keeper(master), keeper(pilot)],
    {
      moved: { [master]: "beacon.gallery" },
      edit: (policy) => ({
        ...policy,
        entities: policy.entities.map(({ discoverBy, ...item }) =>
          item.id === master || item.id === pilot
            ? { ...item, name: "Keeper" }
            : { ...item, ...(discoverBy && { discoverBy }) },
        ),
        game: {
          ...policy.game!,
          points: [{ id: "in", when: { kind: "moved", spaceId: "beacon.tower" } }],
          win: { points: ["in"] },
        } as never,
      }),
    },
  );
  const { winning } = explore(policy, () => world.start(issuer, { search: true }), "first-win");
  expect(winning[0]?.route).toEqual([
    { kind: "move", exit: "north" },
    { kind: "steady", exit: "up", personId: pilot },
    { kind: "leg-up", exit: "up", personId: master },
  ]);
});

it("what holds a thing or a way holds against help too, at the ask and again at the yes", async () => {
  const chain = {
    id: "beacon.chest-chain",
    kind: "chain",
    on: { entityId: "beacon.chest" },
    to: "beacon.desk",
    word: "anchor",
    withstands: 50,
  };
  const lock = {
    id: "beacon.store-lock",
    kind: "lock",
    on: { spaceId: "beacon.hall", exit: "east" },
    word: "mariner",
    withstands: 60,
    fastened: true,
  };
  const fastened = (fastenings: readonly object[]) => (policy: Policy) =>
    ({ ...policy, game: { ...policy.game!, fastenings } }) as Policy;
  // A chest chained to the desk is not lifted by two any more than by one.
  const chained = await lighthouse({}, [], { edit: fastened([chain]) });
  expect(chained.ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal?.code).toBe(
    "fastened",
  );
  // A leg up does not take anyone through a locked way.
  const locked = await lighthouse({ "beacon.hall east": { high: true } }, [], {
    edit: fastened([lock]),
  });
  expect(locked.ada.act({ kind: "leg-up", exit: "east", personId: BO }).refusal?.code).toBe(
    "fastened",
  );
  // A chain fastened between the ask and the yes holds at the yes.
  const loose = await lighthouse({}, [], {
    edit: fastened([{ ...chain, fastened: false }]),
  });
  expect(loose.ada.act({ kind: "lift", objectId: chest, personId: BO }).refusal).toBeUndefined();
  expect(
    loose.ada.act({ kind: "fasten", target: "beacon.chest", word: "anchor" }).refusal,
  ).toBeUndefined();
  expect(
    loose.bo.act({
      kind: "accept",
      personId: ADA,
      help: "lift",
      objectId: chest,
    }).refusal?.code,
  ).toBe("fastened");
  expect(loose.ada.holds()).toEqual([]);
});

it("a yes refused after another's change names nothing the one refused never found", async () => {
  // Ada holds a 15 kg chest and a 5 kg chair; Bo holds an 8 kg hammer. The chest alone Bo can
  // bear (23 kg); with the chair put in it, it is too much (28 kg).
  const offerAndLoad = async (hidden: boolean) => {
    const { ada, bo } = await lighthouse({}, [], {
      weights: {
        "beacon.chest": [15000, "hand"],
        "beacon.chair": [5000, "palm"],
        "beacon.hammer": [8000, "hand"],
      },
      edit: (policy) => ({
        ...policy,
        entities: policy.entities.map((item) =>
          hidden && item.id === "beacon.chest" ? { ...item, discoverBy: "touch" as const } : item,
        ),
      }),
    });
    if (hidden) expect(ada.act({ kind: "touch" }).refusal).toBeUndefined();
    const { look } = ada.look();
    const mine = decodeOpaqueId(
      (look.ok ? look.entities.find(({ name }) => name === "Chest")?.id : undefined) ?? "",
      "ObjectId",
    );
    expect(bo.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
    expect(ada.act({ kind: "pickup", objectId: mine }).refusal).toBeUndefined();
    expect(ada.act({ kind: "pickup", objectId: chair }).refusal).toBeUndefined();
    expect(ada.act({ kind: "give", objectId: mine, characterId: BO }).refusal).toBeUndefined();
    expect(ada.act({ kind: "put", objectId: chair, containerId: mine }).refusal).toBeUndefined();
    const handle = bo.look().together?.[0]?.objectId ?? "";
    return bo.act({
      kind: "accept",
      personId: ADA,
      help: "give",
      objectId: decodeOpaqueId(handle, "ObjectId"),
    }).refusal;
  };
  expect(await offerAndLoad(true)).toEqual({
    code: "too-much",
    reason: "Since you last looked, Ada changed something here. You cannot take it from Ada now.",
  });
  // Bo found this one, and the explanation stays as it was: it names the chest.
  expect(await offerAndLoad(false)).toEqual({
    code: "too-much",
    reason:
      "Since you last looked, Ada moved the Chest. You cannot take it from Ada now. They cannot carry the chest as well. You could keep it instead.",
  });
});

it("a thing held for one is not lent on to a third until that hold ends", async () => {
  const { ada, bo, cal } = await lighthouse({}, [], { cal: true });
  const holdFor = (personId: string) =>
    ({ kind: "accept", personId, help: "hold", objectId: hammer }) as const;
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  expect(ada.act({ kind: "hold", objectId: hammer, personId: BO }).refusal).toBeUndefined();
  expect(bo.act(holdFor(ADA)).refusal).toBeUndefined();
  expect(bo.act({ kind: "hold", objectId: hammer, personId: CAL }).refusal).toEqual({
    code: "busy",
    reason: "That is borne with another or held for one. It cannot change hands until they let go.",
  });
  expect([ada.holds(), bo.holds(), cal.holds()]).toEqual([[], ["Hammer"], []]);
  // Ada's hold still ends with the hammer back in her hands.
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(ada.holds()).toEqual(["Hammer"]);
});

it("help with a way in the dark is asked and given only for a way one can find", async () => {
  const dark = (policy: Policy): Policy => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({
      ...space,
      dark: space.id === "beacon.hall",
    })),
  });
  const { ada, bo } = await lighthouse({ "beacon.hall east": { steady: true } }, [], {
    edit: dark,
  });
  const tooDark = {
    code: "too-dark",
    reason: "It is too dark to find that way.",
  };
  // A steady way, an ordinary one and none at all are told apart by nothing.
  for (const exit of ["east", "north", "nowhere"])
    for (const kind of ["steady", "leg-up"] as const)
      expect(ada.act({ kind, exit, personId: BO }).refusal, `${kind} ${exit}`).toEqual(tooDark);
  expect(bo.look().together).toBeUndefined();
});

it("a character whose day would move it stays while it helps, then goes on", async () => {
  const words = { persona: "p", speech: "s", unavailable: "u" };
  const { ada, bo, world } = await lighthouse({}, [
    {
      ...words,
      id: pilot,
      placeId: "beacon.gallery",
      rounds: [
        { placeId: "beacon.gallery", turns: 3 },
        { placeId: "beacon.hall", turns: 9 },
      ],
    },
  ]);
  const inhabitants = (who: typeof ada) =>
    who
      .look()
      .people.filter(({ kind }) => kind === "inhabitant")
      .map(({ id }) => id);
  ada.act({ kind: "pickup", objectId: hammer });
  ada.act({ kind: "move", exit: "north" });
  // Turn 3 would send the pilot down to the hall.
  expect(ada.act({ kind: "hold", objectId: hammer, personId: pilot }).refusal).toBeUndefined();
  bo.act({ kind: "say", text: "Anyone?" });
  expect([inhabitants(ada), inhabitants(bo)]).toEqual([[pilot], []]);
  // It gives the Hammer back where Ada stands, and only then goes.
  expect(ada.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(ada.holds()).toEqual(["Hammer"]);
  expect([inhabitants(ada), inhabitants(bo)]).toEqual([[], [pilot]]);
  expect(world.replay(ada.session.snapshot().journal)).toStrictEqual(ada.session.snapshot());
});

it("a thing lifted with another is taken before its owner, put back, and guarded all the same", async () => {
  const keeper = "beacon.master";
  const { ada, bo } = await lighthouse({}, [
    {
      id: keeper,
      placeId: "beacon.hall",
      persona: "p",
      speech: "s",
      unavailable: "u",
      owns: [chest],
    },
  ]);
  const known = () =>
    ada.session.beliefsOf!(keeper)!.beliefs.map(({ kind, thing, about }) => [
      kind,
      thing,
      about.face,
    ]);
  const ask = { kind: "lift", objectId: chest, personId: BO } as const;
  const yes = { kind: "accept", personId: ADA, help: "lift", objectId: chest } as const;
  // An ask takes nothing; the yes does, and the one who asked is the taker.
  ada.act(ask);
  expect(known()).toEqual([]);
  expect(bo.act(yes).refusal).toBeUndefined();
  expect(known()).toEqual([["took", "the Chest", ADA]]);
  expect(bo.act({ kind: "let-go" }).refusal).toBeUndefined();
  expect(known()).toEqual([
    ["took", "the Chest", ADA],
    ["returned", "the Chest", BO],
  ]);
  // Asked before the keeper guards it, the lift is refused at the yes, and any later ask at once.
  ada.act(ask);
  ada.act({ kind: "talk", characterId: keeper, answer: { text: "[guard] Mine." } });
  for (const refusal of [bo.act(yes).refusal, ada.act(ask).refusal])
    expect(refusal).toMatchObject({
      code: "guarded",
      reason: expect.stringMatching(/The Keeper guards the Chest and will not let you take it\./u),
    });
});
