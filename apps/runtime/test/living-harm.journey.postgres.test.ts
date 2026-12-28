// test-tier: 1
// test-seconds: 40
// test-claim: Living guests choose personal and away risks, perceive only their own health costs and confirm death. A struck resident remembers the attacker.
// test-reason: Private and shared entry, guest cursors and resident memory cross the Worker and PostgreSQL.
import { expect, it, type OnTestFinishedHandler } from "vitest";
import { guestWorlds, pair } from "./guest-shared-world.js";
import { decodeStored, storedState } from "./stored-state.js";
import { truthOf } from "./world-fixture.js";

const { toolId, targetId: desk } = pair,
  keeper = "beacon.master",
  chest = "beacon.chest";
const defeat = { name: "Defeat", says: "You lost.", result: "loss", others: "neither" };
const present = { kind: "harm-agreement", choice: "present" };
const pickup = { kind: "carry", act: "pickup", thingId: toolId };
async function game(finish: (handler: OnTestFinishedHandler)=>void, mode = "normal") {
  const { call, fixture } = await (await guestWorlds(finish))("injury", true, undefined, {
    modelsOff: true,
    time: "play",
    steadyWeather: true,
    ...(mode==="guard" && {decisionAndTideIntervalMs:600000n}),
    tellDeeds: mode==="resident",
    behavior:{...(mode==="guard" && {hungerWeight:0,utility:{schemaVersion:1,scorer:"clockgrove.routine-utility",scorerVersion:1,biteQuantity:1,expectationWeight:0,hungerReliefPerUnit:1000,perceptionRange:5000n,thirstReliefPerUnit:1000,thirstWeight:0,travelWeight:2000,unitsPerSecond:1000n}}),wellbeing:{schemaVersion:1,criticalHealth:2000,healthLossPerInterval:100,healthRecoveryPerInterval:0,thirstPerInterval:50,urgentHunger:7000,urgentThirst:7000}},
    facts: [
      ["beacon.axe-01", 1500, "wood"],
      [chest, 2000, "glass"],
      [desk, 5000, "wood"],
      [toolId, 3000, "iron"],
    ].flatMap(([subject, mass, material]) => [
      { subject, fact: "mass", value: mass },
      { subject, fact: "material", value: material },
    ]),
    policy: {
      livingOnly: true,
      carrying: true,
      actLengths:{use:0,care:0,pickup:0,drop:0,move:0},
      steppedOutBody: "live",
      game: {
        harm: true,
        visitors: { maximum: 4 },
        structure: [
          { id: desk, part: "post", bears: 20000 },
          { id: chest, part: "panel", restsOn: [desk], bears: 0 },
        ],
      },
      playerNeeds:
        mode === "safe"
          ? {}
          : {
              harmSteps: {
                blow: mode === "fatal" ? 5000 : 1500,
                fall: 500,
                collapse: 900,
                deepWater: 1300,
                residents: true,
                battles: [{ gameId: "siege", loss: 1100 }],
              },
            },
      waters: [
        {
          spaceId: "beacon.gallery",
          levels: ["Dry", "Deep"],
          level: 1,
          deepAt: 1,
          every: 1,
          driver: "rise",
        },
      ],
      games: [
        {
          id: "siege",
          name: "Siege",
          about: "Hold out.",
          players: { min: 1, max: 2 },
          start: { on: "players" },
          atOnce: 1,
          endings: [
            {
              ...defeat,
              id: "end",
              how: "Defeated.",
              who: "any",
              when: { is: "player-in", space: "beacon.hall" },
            },
          ],
          givingUp: defeat,
          agreeing: defeat,
        },
      ],
      ...(mode === "guard" && {
        residentRounds: [
          {
            actorId: keeper,
            startSpaceId: "beacon.hall",
            intervalMs: 105000,
            steps: [
              { kind: "take", objectId: toolId },
              { kind: "strike", objectId: toolId },
            ],
          },
        ],
      }),
    },
  });
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    expect(result.error, JSON.stringify(result.value.error ?? result.value.reason)).toBe(false);
    return result.value;
  };
  const act = (token: string, action: object | string) =>
    ask("play_act", { token, ...(typeof action === "string" ? { words: action } : { action }) });
  const play = async (token: string, action: object | string) => {
    const result = await act(token, action);
    expect(result.outcome, JSON.stringify([action, result.outcome?.code])).toMatchObject({
      status: "committed",
    });
    return result;
  };
  const ada = await ask(
    mode === "private" ? "play_start" : "play_join",
    mode === "private" ? { entry: "invited", time: "play" } : { name: "Ada" },
  );
  const join = () =>
    ask("play_join", { name: "Ben", ...(ada.invitation && { invitation: ada.invitation }) });
  const sql = truthOf(fixture as never);
  const state = async () =>
    decodeStored(JSON.parse(await sql(`SELECT ${storedState()} FROM clockgrove.partition_states`)))
      .state;
  return { ada, join, act, play, ask, sql, state };
}
const strike = (targetId: string) => ({ kind: "strike", toolId, targetId });
function felt(
  result: { items: unknown[]; look: { condition: { health: number } } },
  cause: string,
  from: number,
  to: number,
) {
  expect(result.look.condition.health).toBe(to);
  expect(result.items).toContainEqual(
    expect.objectContaining({
      category: "danger",
      private: true,
      text: `${cause} took your health from ${from} to ${to}.`,
      eventIds: [expect.any(String)],
    }),
  );
}

it("entry 1 asks on start and join and requires everyone", async ({ onTestFinished }) => {
  const { ada, join, act, play, ask } = await game(onTestFinished, "private");
  const ben = await join();
  for (const player of [ada, ben]) {
    expect(player.howTo).toContain("a blow from a player or resident costs 1500");
    expect(player.howTo).toContain("Do you agree");
    expect(player.may.act).toContainEqual(present);
  }
  await play(ben.token, present);
  const held = await play(ada.token, pickup);
  expect(held.may.act).toContainEqual({ kind: "strike" });
  expect((await act(ada.token, strike(ben.personaId))).outcome.code).toBe("no-harm");
  expect((await ask("play_look", { token: ben.token })).look.condition.health).toBe(10000);
});
it("entry 2 perceives blows, falling things, collapse, battle loss and deep water", async ({
  onTestFinished,
}) => {
  const { ada, join, play, ask, act } = await game(onTestFinished);
  const ben = await join();
  const { token } = ada;
  await play(token, present);
  await play(ben.token, "agree to harm while present only");
  await play(token, pickup);
  const attack = await play(token, strike(ben.personaId));
  expect(JSON.stringify(attack)).not.toContain("health from 10000 to 8500");
  felt(await ask("play_look", { token: ben.token }), "A blow", 10000, 8500);
  felt(await play(token, { ...pickup, act: "drop" }), "A falling object", 10000, 9500);
  await play(token, pickup);
  const hit = { kind: "hit", toolId, targetId: desk };
  await play(token, hit);
  const warning=await act(token,hit);
  expect(warning.outcome.reason).toContain("bring down Chest");
  felt(await play(token, {...hit,confirm:warning.outcome.confirm}), "A collapse", 9500, 8600);
  felt(await play(token, { kind: "game-start", game: "siege" }), "A lost battle", 8600, 7500);
  felt(await play(token, { kind: "go", exit: "north" }), "Deep water", 7500, 6200);
});
it("entry 2 perceives the keeper's scheduled blow", async ({ onTestFinished }) => {
  const { ada, play, state, sql } = await game(onTestFinished, "guard");
  await play(ada.token, present);
  const rest=await play(ada.token, { kind: "rest", minutes: 2 });
  const world=await state();
  expect(world.entities.find(e=>e.objectId===keeper)?.selectedAction?.kind ?? "").not.toMatch(/rest|seek/u);
  expect(world.residentRounds).toMatchObject([{actorId:keeper,nextAt:null}]);
  expect(world.visitors?.[0]?.spaceId).toBe("beacon.hall");
  expect(world.entities.find(e=>e.objectId===keeper)?.spaceId).toBe("beacon.hall");
  expect(world.entities.find(e=>e.objectId===toolId)?.heldBy).toMatchObject({kind:"character",objectId:keeper});
  expect(await sql("SELECT payload->'kernelEvent' FROM clockgrove.events WHERE event_type='resident.stepped' ORDER BY partition_sequence DESC LIMIT 1")).toContain("blow");
  felt(rest, "A blow", 10000, 8500);
});
it("entry 3 withdrawal, entry 5 away permission and entry 4 fatal confirmation", async ({
  onTestFinished,
}) => {
  const { ada, join, play, act, ask, state } = await game(onTestFinished,"fatal");
  const ben = await join();
  await play(ada.token, pickup);
  await play(ada.token, present);
  const refused = async () =>
    expect((await act(ada.token, strike(ben.personaId))).outcome).toMatchObject({
      status: "refused",
      code: "no-harm",
      reason: expect.stringContaining("Everyone present"),
    });
  await refused();
  await play(ben.token, present);
  await play(ada.token, strike(ben.personaId));
  await play(ben.token, "withdraw harm agreement");
  await refused();
  expect((await ask("play_look", { token: ben.token })).look.condition.health).toBe(5000);
  await play(ben.token,present);
  const away = () => ask("play_leave", { token: ben.token, stepOut: true });
  const back = () => ask("play_join", { token: ben.token });
  await away();
  expect((await act(ada.token, strike(ben.personaId))).outcome.reason).toContain("while away");
  expect((await back()).look.condition.health).toBe(5000);
  await play(ben.token, { ...present, choice: "including-away" });
  await away();
  await play(ada.token, strike(ben.personaId));
  expect((await back()).look.condition.health).toBe(0);
  const warning = await act(ben.token, { kind: "fatal" });
  expect(warning.outcome).toMatchObject({
    code: "confirmation-required",
    reason: expect.stringContaining("permanently"),
  });
  const needs = async () =>
    (await state()).visitors!.find((b) => b.personaId === ben.personaId)!.needs!;
  expect((await needs()).diedBy).toBeUndefined();
  await play(ben.token, { kind: "fatal", confirm: warning.outcome.confirm });
  expect((await needs()).diedBy).toBeTruthy();
});
it("entry 6 records the injured keeper's memory of the visible attacker", async ({
  onTestFinished,
}) => {
  const { ada, play, state, sql } = await game(onTestFinished,"resident");
  await play(ada.token, pickup);
  await play(ada.token, { kind: "hit", toolId, targetId: keeper });
  expect((await state()).wellbeing?.entries.find((e) => e.objectId === keeper)?.health).toBe(8500);
  expect(
    await sql(
      `SELECT payload->'participants' FROM clockgrove.cognitive_events WHERE event_type='EpisodeRecorded' AND actor_id='${keeper}' AND payload->'participants' ? '${ada.personaId}'`,
    ),
  ).toContain(keeper);
});
it("entry 7 keeps ordinary play and records free of external harm", async ({ onTestFinished }) => {
  const { ada, play, state, sql } = await game(onTestFinished, "safe");
  expect(ada.howTo).not.toContain("hurt");
  expect(JSON.stringify(ada.may)).not.toContain("harm-agreement");
  await play(ada.token, pickup);
  await play(ada.token, { ...pickup, act: "drop" });
  const body = (await state()).visitors![0]!;
  expect(body.needs?.health).toBe(10000);
  expect(body).not.toHaveProperty("harmAgreement");
  expect(
    await sql(
      "SELECT count(*) FROM clockgrove.events WHERE payload::text LIKE '%harmAgreement%' OR payload::text LIKE '%\"harm\"%'",
    ),
  ).toBe("0");
});
