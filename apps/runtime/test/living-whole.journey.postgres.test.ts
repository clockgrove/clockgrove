// test-tier: 1
// test-seconds: 45
// test-claim: Two friends break, burn, light, lock, mend and restore things in one scored private game, and it replays the same.
// test-reason: Breakage, structures, fire, lamps, fastenings, needs, harm, scores and records must agree in one saved PostgreSQL world.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { desk, facts, gallery, hammer } from "./living-play.js";

const [mallet, chest, flask, lamp] = ["axe-01", "chest", "glass", "chair"].map(
  (id) => `beacon.${id}`,
) as [string, string, string, string];
const board = `${desk}.piece-1`;
const names: Record<string, object> = {
  [mallet]: { name: "Hammer" },
  [flask]: { name: "Flask" },
  [lamp]: { name: "Lamp", light: { flame: true, heat: true } },
};
const wick = { schemaVersion: 1, kind: "oil", objectId: lamp, quantity: 1, change: "use" };
const wear = { schemaVersion: 1, criticalHealth: 2000, healthRecoveryPerInterval: 0 };
const oil = {
  kind: "oil",
  one: "measure of oil",
  many: "measures of oil",
  mass: 10,
  splits: true,
  archetypeId: "beacon.glass-kind@1",
};
const rooms = [
  { is: "player-in", space: gallery },
  { is: "player-holds", thing: lamp },
];

it("plays the whole at once", async ({ onTestFinished }) => {
  const world = await (await guestWorlds(onTestFinished))("whole", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    decisionAndTideIntervalMs: 60000n,
    stacks: {
      chair: ["oil", 4, { lowAt: 2, low: "The lamp burns low.", out: "The lamp goes out." }],
      glass: ["oil", 4],
    },
    elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
    facts: [
      ...facts(mallet, { mass: 800, material: "oak", size: "hand" }),
      ...facts(lamp, { mass: 400, material: "brass", size: "hand" }),
      ...facts(chest, { bears: 1500, mass: 2000, material: "oak", size: "armful" }),
      ...facts(desk, { mass: 5000, material: "oak" }),
      ...facts(flask, { mass: 300, material: "tin", size: "hand" }),
      ...facts(hammer, { mass: 3000, material: "iron", size: "hand" }),
      ...facts("visitor", { mends: ["wood"] }),
    ].sort((a, b) => (a.subject + " " + a.fact < b.subject + " " + b.fact ? -1 : 1)),
    behavior: {
      environment: {
        schemaVersion: 1,
        dayLengthMs: 86400000n,
        phases: [{ name: "day", startMs: 0n, lightBand: "bright", drying: true }],
        wetThreshold: 3000,
        discomfortThreshold: 6000,
        weatherSegments: [
          { durationMs: 480000n, rainIntensity: 0, temperatureBand: "mild" },
          { durationMs: 3000000n, rainIntensity: 5000, temperatureBand: "mild" },
        ],
      },
      wellbeing: {
        ...wear,
        healthLossPerInterval: 100,
        thirstPerInterval: 0,
        urgentHunger: 7000,
        urgentThirst: 7000,
      },
      amounts: { schemaVersion: 1, kinds: [oil] },
      processes: [
        {
          id: "wick",
          firstAtMs: 60000n,
          periodMs: 60000n,
          principalId: "steward",
          command: { type: "amount.settle", payload: { ...wick, when: { burning: true } } },
        },
      ],
    },
    policy: (policy) => ({
      livingOnly: true,
      carrying: true,
      actLengths: { use: 0, care: 0, pickup: 0, drop: 0, move: 0, light: 0, hold: 0 },
      entities: policy.entities.map((item) => ({ ...item, ...names[item.id] })),
      spaces: policy.spaces.map((s) => (s.id === gallery ? { ...s, dark: true } : s)),
      mobility: {
        ...policy.mobility!,
        archetypes: ["hammer", "chair", "chest", "axe-01", "glass"].map((id) => ({
          id: `beacon.${id}-kind`,
          mobility: "world",
          ...(id === "chest" && { container: { open: true } }),
        })),
      },
      playerNeeds: { harmSteps: { collapse: 900 } },
      fastenings: [
        {
          id: "lid",
          kind: "lock",
          on: { entityId: chest },
          word: "Silver morning",
          withstands: 60,
        },
      ],
      fire: true,
      harm: true,
      maximumPlayers: 4,
      structure: [
        { id: desk, part: "post", bears: 20000 },
        { id: chest, part: "panel", restsOn: [desk], bears: 3000 },
      ],
      games: [
        {
          id: "salvage",
          name: "Salvage",
          about: "Bring the lamp up, full.",
          players: { min: 1, max: 2 },
          start: { on: "players" },
          needs: [
            {
              when: { kind: "use", use: "hit", targetId: desk },
              tool: hammer,
              refusal: "Only the iron one will do.",
            },
          ],
          score: {
            name: "Finds",
            shared: true,
            ranks: [
              { score: 0, title: "Hand" },
              { score: 2, title: "Salvor" },
            ],
            points: [
              {
                id: "word",
                says: "You spoke the word.",
                when: { is: "acted", act: "unfasten", thing: chest },
              },
              {
                id: "mend",
                worth: 2,
                says: "You mended the desk.",
                when: { is: "acted", act: "mend", thing: desk },
              },
            ],
          },
          endings: [
            {
              id: "up",
              name: "Lit",
              how: "Bring the lamp up, full.",
              says: "The lamp is up.",
              when: { is: "all", of: [...rooms, { is: "amount", thing: lamp, atLeast: 4 }] },
              result: "win",
              others: "loss",
            },
          ],
        },
      ],
    }),
  });
  const run = async (name: string, args: object) => {
    const { value, error, text } = await world.call(name, { ...args });
    expect(error, text).toBe(false);
    return value;
  };
  const ada = await run("play_start", { name: "Ada", entry: "invited", time: "play" });
  const ben = await run("play_join", { name: "Ben", invitation: ada.invitation });
  const told = new Map<object, string[]>([
    [ada, []],
    [ben, []],
  ]);
  const act = async (who: typeof ada, action: object) => {
    const { token } = who;
    let turn = await run("play_act", { token, action });
    const { retry } = turn.outcome;
    if (retry) turn = await run("play_act", { token, retry });
    told.get(who)!.push(...(turn.items ?? []).map((item: { text?: string }) => item.text));
    return turn;
  };
  const play = async (who: typeof ada, action: object, warning?: string) => {
    let turn = await act(who, action);
    if (warning) {
      expect(turn.outcome).toMatchObject({ code: "confirmation-required", reason: warning });
      turn = await act(who, { ...action, confirm: turn.outcome.confirm });
    }
    expect(turn.outcome, JSON.stringify(action)).toMatchObject({ status: "committed" });
    return turn.look;
  };
  const refuse = async (who: typeof ada, action: object, code: string, reason: string) =>
    expect((await act(who, action)).outcome).toMatchObject({ status: "refused", code, reason });
  const why = async ({ token }: typeof ada, thing: string) =>
    (await run("play_why", { token, thing })).changes;
  const minute = async () => {
    await play(ada, { kind: "sleep", minutes: 1 });
    return play(ben, { kind: "sleep", minutes: 1 });
  };
  const take = (thingId: string) => ({ kind: "carry", act: "pickup", thingId });
  const drop = (thingId: string) => ({ kind: "carry", act: "drop", thingId });
  const move = (kind: string, objectId: string) => ({ kind, objectId, containerId: chest });
  const hit = { kind: "hit", toolId: hammer, targetId: desk };
  const speak = { kind: "say", text: "silver  MORNING" };
  const north = { kind: "go", exit: "north" };
  const fire = ["firelight", "smoke", "crackling"].map((cue) => ({ cue, exit: "south" }));

  await play(ada, { kind: "game-start", game: "salvage" });
  await play(ada, { kind: "game-invite", gameId: "game-1", personaId: ben.personaId });
  await play(ben, { kind: "game-join", gameId: "game-1" });
  const claim = { kind: "own-claim", objectId: desk };
  await play(ben, claim);
  await play(ben, { kind: "own-allow", objectId: desk, to: ada.personaId });
  // Two things are called Hammer. Each act reaches the one it names.
  await play(ada, take(mallet));
  await refuse(ada, { ...hit, toolId: mallet }, "needs-piece", "Only the iron one will do.");
  await play(ada, drop(mallet));
  await play(ada, take(hammer));
  const cracked = await play(ada, hit);
  expect(cracked.visibleFacts).toContainEqual({
    subject: desk,
    fact: "damage",
    value: "cracked",
    words: "It is cracked.",
    senses: ["sight"],
  });
  expect(cracked.visibleFacts).toContainEqual({
    subject: desk,
    fact: "owner",
    value: "another",
    words: "It belongs to another player.",
    senses: ["sight"],
  });
  const mend = { ...hit, kind: "mend", materialId: mallet };
  await play(ada, mend, "This will permanently consume Hammer.");
  await play(ada, hit);

  await refuse(ben, move("put", flask), "inaccessible", "Open Chest first. A lock holds it shut.");
  await play(ada, speak);
  await refuse(
    ada,
    move("put", hammer),
    "does-not-fit",
    "Chest would not hold the weight of Hammer as well. You could keep holding it.",
  );
  await refuse(ada, hit, "no-harm", "Everyone present must agree before a player can be hurt.");
  for (const who of [ada, ben]) await play(who, { kind: "harm-agreement", choice: "present" });
  const falls = "This will permanently break Desk. This will bring down Chest.";
  expect((await play(ada, hit, falls)).condition.health).toBe(9100);
  await play(ada, take(lamp));
  await refuse(ada, { ...hit, targetId: lamp }, "sealed", "That condition is final.");

  await play(ada, { kind: "light", target: lamp });
  const burns = "This will set the target on fire. It can burn to ash.";
  await play(ada, { kind: "hold", objectId: lamp, targetId: board }, burns);
  await play(ada, drop(hammer));
  expect((await play(ada, north)).fireCues).toEqual(fire);
  await play(ben, move("put", flask));
  expect(told.get(ben)).toEqual(
    expect.arrayContaining([
      "A collapse took your health from 10000 to 9100.",
      "Desk breaks into 2 boards and splinters.",
      "Chest falls.",
      "Ada lights board.",
    ]),
  );
  await play(ben, take(chest));
  expect((await play(ben, north)).light).toBe("illuminated");
  await play(ben, drop(chest));
  await play(ada, move("put", lamp));
  // The lid covers the lamp, and the word that opened it shuts it again.
  const shut = { kind: "fasten", target: chest };
  const letters = "Letters are cut around it, as if it waits for a word.";
  await refuse(ben, shut, "fastened", letters);
  expect((await play(ben, { ...shut, word: "Silver morning" })).light).toBe("dark");
  expect((await play(ben, speak)).light).toBe("illuminated");
  await play(ada, move("take-out", lamp));
  await play(ben, move("take-out", flask));
  while ((await minute()).light !== "dark");
  await play(ada, drop(lamp));
  expect(told.get(ada)).toEqual(
    expect.arrayContaining(["The lamp burns low.", "The lamp goes out."]),
  );
  await play(ben, { kind: "amount-join", objectId: flask, withObjectId: lamp });
  await play(ada, take(lamp));

  const { ended } = await run("play_games", { token: ben.token });
  expect(ended).toMatchObject([
    {
      ending: "up",
      says: "The lamp is up.",
      actor: { name: "Ada" },
      players: [
        { name: "Ada", result: "win", score: 3 },
        { name: "Ben", result: "loss", score: 0 },
      ],
    },
  ]);
  expect((await run("play_games", { token: ada.token })).ended[0].score).toMatchObject({
    rank: "Salvor",
    changes: [{ says: "You mended the desk." }, { says: "You spoke the word." }],
  });
  await play(ada, { kind: "go", exit: "south" });
  const history = [
    { how: "blow", by: ada.personaId, act: "hit", tool: hammer, from: "whole", to: "cracked" },
    { how: "mend", from: "cracked", to: "whole", used: mallet },
    { how: "blow", from: "whole", to: "cracked" },
    { how: "blow", from: "cracked", to: "broken", pieces: expect.arrayContaining([board]) },
  ];
  // Nobody saw the board burn away. The starter and the claimer of the desk still read it.
  const burned = [
    ...history,
    { how: "caught", by: ada.personaId },
    { how: "burned", by: ada.personaId, from: "burning", to: "ash" },
  ];
  for (const who of [ada, ben]) expect(await why(who, board)).toMatchObject(burned);
  const restore = { kind: "restore", targetId: desk };
  await refuse(ben, restore, "policy-denied", "Restoring is not allowed for you here.");
  const back =
    "Desk will return where it broke on the ground. Remaining pieces will disappear, including carried ones. Used material stays used.";
  await play(ada, restore, back);
  expect(await why(ada, desk)).toMatchObject([
    { how: "heat", act: "exposure", from: "cold", to: "warm" },
    ...history,
    { how: "restore", by: ada.personaId, from: "broken", to: "cracked" },
  ]);
  await refuse(ada, claim, "not-yours", "Desk belongs to another player. Ben claims Desk.");
  await journalOf(world).replays();
}, 240_000);
