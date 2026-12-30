// test-tier: 1
// test-seconds: 30
// test-claim: Three friends come into one private world, talk, carry together, hold hidden pieces and win it, each told only what they perceive.
// test-reason: The whole goal runs through /mcp, membership and replay on one PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("plays one world with friends from the invitation to the win", {
  timeout: 180_000,
}, async ({ onTestFinished }) => {
  const [hammer, lamp, gallery] = ["beacon.hammer", "beacon.axe-01", "beacon.gallery"];
  const game = {
    id: "watch",
    name: "Watch",
    about: "Bring the hammer up.",
    start: { on: "world" },
    players: { min: 1, max: 4 },
    score: { name: "Points", points: [{ id: "up", when: { is: "player-in", space: gallery } }] },
    endings: [
      {
        id: "lit",
        name: "Lit",
        how: "Hold the axe in the gallery.",
        says: "The light turns.",
        when: {
          is: "all",
          of: [
            { is: "player-in", space: gallery },
            { is: "player-holds", thing: lamp },
          ],
        },
        result: "win",
        others: "loss",
        world: "stops",
      },
    ],
  };
  const started = await (await guestWorlds(onTestFinished))("friends", true, undefined, {
    time: "play",
    modelsOff: true,
    steadyWeather: true,
    facts: [
      { subject: hammer, fact: "mass", value: 1800 },
      { subject: hammer, fact: "people", value: 2 },
    ],
    policy: {
      carrying: true,
      games: [game],
      holdings: [
        {
          id: "signs",
          stream: "weather",
          deal: 1,
          outside: "count",
          pieces: ["sun", "moon", "star", "wave"].map((id) => ({ id, name: `The ${id}` })),
        },
      ],
    },
  });
  const { call } = started;
  const run = async (tool: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const ada = await run("play_start", { name: "Ada" });
  const join = (name: string) => run("play_join", { name, invitation: ada.invitation });
  const [bo, cy] = [await join("Bo"), await join("Cy")];
  expect(bo.look.goals ?? bo.howTo, JSON.stringify(bo)).toBeDefined();
  const act = async (who: typeof ada, action: object) => {
    const answer = await run("play_act", { token: who.token, action });
    expect(answer.outcome, JSON.stringify(action)).toMatchObject({ status: "committed" });
    return answer;
  };
  const told = async (who: typeof ada) => run("play_look", { token: who.token });
  for (const who of [ada, bo, cy]) await told(who);

  // Each holds a piece of their own, and knows only how many the others hold.
  const hand = async (who: typeof ada) => (await told(who)).look.holding;
  const [mine, theirs] = [await hand(ada), await hand(bo)];
  expect([mine, theirs]).toMatchObject([
    { pieces: [{ private: true }], others: [{ count: 1 }, { count: 1 }] },
    { pieces: [{ private: true }], others: [{ count: 1 }, { count: 1 }] },
  ]);
  const piece = mine.pieces[0];
  expect(JSON.stringify(theirs)).not.toContain(piece.name);
  await act(ada, { kind: "show", pieceId: piece.id, personId: bo.personaId });
  const [shown, unseen] = [await told(bo), await told(cy)];
  expect(JSON.stringify(shown.items)).toContain(piece.name);
  expect(JSON.stringify(unseen.items)).not.toContain(piece.name);

  await act(ada, { kind: "whisper", personId: bo.personaId, text: "Take the axe." });
  await act(cy, { kind: "say", text: "Ready." });
  await act(ada, { kind: "emote", text: "nods" });
  const [heard, beside] = [await told(bo), await told(cy)];
  const words = ({ items }: any) => items.map(({ speech }: any) => speech?.text ?? speech);
  expect(words(heard)).toEqual(["Take the axe.", "Ready.", "nods"]);
  expect(words(beside)).toEqual(["nods"]);

  // Bo comes along with the load, and Cy sees them go but not what they do upstairs.
  await act(ada, { kind: "lift", objectId: hammer, personId: bo.personaId });
  await act(bo, { kind: "accept", help: "lift", objectId: hammer, personId: ada.personaId });
  await act(ada, { kind: "go", exit: "north" });
  await act(bo, { kind: "let-go" });
  await act(bo, { kind: "say", text: "Up here." });
  const below = await told(cy);
  expect(below.items.map(({ text }: any) => text)).toEqual([
    "Ada asks Bo to help lift Hammer.",
    "Bo agrees to help Ada lift Hammer.",
    "Ada and Bo lift Hammer together.",
    "You hear heavy footsteps.",
    "Ada and Bo carry Hammer out together, by the way north.",
  ]);
  for (const who of [ada, bo])
    expect((await run("play_games", { token: who.token })).playing[0].score.yours).toBe(1);

  await act(bo, { kind: "go", exit: "south" });
  await act(bo, { kind: "carry", act: "pickup", thingId: lamp });
  const won = await act(bo, { kind: "go", exit: "north" });
  for (const who of [ada, bo, cy]) {
    const { ended, over } = await run("play_games", { token: who.token });
    expect(over).toBe("game-1");
    expect(ended).toMatchObject([
      {
        ending: "lit",
        says: "The light turns.",
        actor: { name: "Bo" },
        players: [
          { name: "Ada", result: "loss", score: 1 },
          { name: "Bo", result: "win", score: 1 },
          { name: "Cy", result: "loss", score: 0 },
        ],
      },
    ]);
    expect(
      (await call("play_act", { token: who.token, action: { kind: "say", text: "Again?" } })).value
        .outcome,
    ).toMatchObject({ status: "refused", code: "world-over" });
  }
  await run("play_leave", { token: cy.token });
  await journalOf(started).replays();
});
