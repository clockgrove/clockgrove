// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: A resident chooses among legal targets, tries a feat and confirms destructive work before passing.
import { expect, it } from "vitest";
import { chairSource } from "../../simulator/test/damage-inputs.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living } from "./living-lighthouse.js";

const actorId = "beacon.master";
const hammer = "beacon.hammer";
const gameId = "game-1";
const pass = { action: { kind: "game-pass", gameId } };
async function table(
  acts: string[],
  pieces: string[],
  picks: RegExp[],
  extra: object = {},
  privateWorld = false,
) {
  const menus: string[][] = [];
  const room = await chairSource({ visitors: { maximum: 2 } });
  if (acts.includes("say")) {
    const path = "actors/pilot.json";
    const pilot = decodeResource(room.resources[path]!, path) as Json;
    pilot.placement.space.id = "beacon.hall";
    room.resources[path] = encodeResource(pilot);
    room.manifest.actors.find((a: Json) => a.path === path).sha256 = await sha256Hex(
      room.resources[path],
    );
  }
  const source = await editVisitorPolicy(room, (policy) => ({
    ...policy,
    games: [
      {
        id: "table",
        name: "Table",
        about: "Play.",
        players: { min: 2, max: 2 },
        start: { on: "players" },
        turns: {
          acts,
          pieces,
          leaveOnExit: false,
          characters: [{ actorId, model: { alias: "choose", maxCostMicrousd: 1 } }],
          phases: [{ id: "turn", rule: "ordered", end: { count: 1 } }],
        },
        endings: [
          {
            id: "late",
            name: "Late",
            how: "Wait.",
            says: "Over.",
            when: { is: "elapsed", ms: 900000 },
            result: "neither",
          },
        ],
        ...extra,
      },
    ],
  }));
  const world = await living(source, [], {}, undefined, undefined, false, privateWorld, () => ({
    async pick({ options }) {
      const pick = picks[menus.length];
      menus.push(Object.values(options).map(String));
      const label =
        Object.keys(options).find((key) => pick?.test(String(options[key]))) ?? "absent";
      return {
        status: "completed",
        label,
        model: "choose",
        confidence: null,
        costMicrousd: 0,
        latencyMs: 0,
      };
    },
  }));
  await world.join("ada");
  expect(
    (await world.act("ada", "visitor.commons", { action: { kind: "game-start", game: "table" } }))
      .refusal,
  ).toBeUndefined();
  const play = async () => {
    const result = await world.act("ada", "visitor.commons", pass);
    expect(result.refusal).toBeUndefined();
    return result.events;
  };
  return { world, menus, play };
}

it("offers a legal pickup and hands the hammer to a local player", async () => {
  const { world, menus, play } = await table(
    ["take", "give", "accept-gift"],
    [hammer],
    [/pick up .*hammer/i, /give .*hammer to visitor 1/i],
  );
  await play();
  expect(menus[0]).toEqual(["pick up Hammer"]);
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "character", objectId: actorId });
  await play();
  expect(menus[1]).toEqual(["give Hammer to visitor 1"]);
  expect(menus.flat()).not.toContain("Pass this turn");
  expect(world.state().gifts).toMatchObject([
    { from: { personaId: actorId }, to: { personaId: "visitor-person-1" }, objectId: hammer },
  ]);
  expect(
    (
      await world.act("ada", "visitor.mobility", {
        action: { kind: "pickup", objectId: "beacon.glass" },
      })
    ).refusal,
  ).toBeUndefined();
  const giftId = world.state().gifts![0]!.id;
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "accept-gift", giftId } }))
      .refusal,
  ).toBeUndefined();
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "persona", personaId: "visitor-person-1" });
});

it("tells a player from one who took the other's label for a name", async () => {
  const { world, menus, play } = await table(
    ["take", "give"],
    [hammer],
    [/pick up .*hammer/i, /give .*hammer to visitor 2/i],
  );
  const joined = await world.act("bo", "visitor.join", { name: "visitor 1" });
  expect(joined.refusal).toBeUndefined();
  await play();
  await play();
  expect(menus[1]).toEqual(["give Hammer to visitor 2", "give Hammer to visitor 3"]);
  expect(world.state().gifts).toMatchObject([{ to: { personaId: "visitor-person-1" } }]);
});

it("plays a missed pickup, succeeds, then can only pass", async () => {
  const { world, menus, play } = await table(
    ["take"],
    [hammer],
    [/Try .*hammer.*poor/i, /Try .*hammer.*good/i],
    {
      tests: [
        {
          id: "lift",
          does: "Lift the hammer.",
          act: { kind: "pickup", objectId: hammer },
          good: { happens: true, words: "Up." },
          fair: { happens: true, words: "Lifted." },
          poor: { happens: false, words: "Miss." },
        },
      ],
    },
    true,
  );
  for (const result of ["poor", "good"]) {
    const events = await play();
    const claim = events.find(
      (e) => (e.payload as { fact?: { action?: string } }).fact?.action === "game-try",
    );
    expect(claim).toMatchObject({
      attribution: {
        principalId: "game-character",
        personaId: actorId,
        worldMembershipId: "game-character:beacon.master",
      },
      payload: {
        fact: {
          action: "game-try",
          gameId,
          personaId: actorId,
          test: "lift",
          result,
          happens: result === "good",
          source: "client",
        },
      },
    });
    if (result === "poor") expect(world.thing(hammer)?.heldBy).toBeUndefined();
  }
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "character", objectId: actorId });
  await play();
  expect(menus[2]).toEqual(["Pass this turn"]);
});

it("confirms breaking a chair and chooses its material to mend the desk", async () => {
  const { world, menus, play } = await table(
    ["take", "use"],
    [hammer, "beacon.chair", "beacon.desk"],
    [/pick up .*hammer/i, /hit .*Chair/i, /hit .*Chair/i, /mend .*desk.*using board/i],
  );
  await play();
  await play();
  expect(world.thing("beacon.chair")?.damage?.step).toBe("cracked");
  await play();
  expect(world.thing("beacon.chair")).toBeUndefined();
  await play();
  expect(menus[3]).toContainEqual(expect.stringMatching(/mend .*desk.*using board/i));
  expect(world.thing("beacon.desk")?.damage).toMatchObject({ mended: true });
});

it("addresses another resident with words and a sound before taking a turn", async () => {
  const { menus, play } = await table(
    ["say", "sound", "take"],
    [hammer],
    [/to Pilot, who answers.*Play\./, /pick up Hammer/, /knock or bang toward Pilot/],
  );
  const first = await play();
  expect(menus[0]).toContain("say these very words to Pilot, who answers: Play.");
  expect(first).toContainEqual(
    expect.objectContaining({
      type: "VisitorSpeech",
      attribution: expect.objectContaining({ personaId: actorId }),
      payload: expect.objectContaining({ kind: "say", text: "Play." }),
    }),
  );
  expect(await play()).toContainEqual(
    expect.objectContaining({
      type: "visitor.sound",
      payload: expect.objectContaining({
        kind: "knock",
        at: { kind: "character", characterId: "beacon.pilot" },
      }),
    }),
  );
});
