// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: Living games gate resolved acts and claims on the player's private pieces, tools, skills, free hands and agreed help without observable effects.
import type { PrincipalId, WorldMembershipId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { createSimulatorPackPorts } from "../../simulator/src/index.js";
import { chairSource } from "../../simulator/test/damage-inputs.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  type PlainFactRecord,
} from "../../world-pack-sdk/src/index.js";
import { createTimelineClockPolicy } from "../src/index.js";
import { living, PLAYERS, type Policy } from "./living-lighthouse.js";

const objectId = "beacon.hammer";
const containerId = "beacon.chest";
const targetId = "beacon.desk";
const acts = [
  { kind: "pickup", objectId: "beacon.axe-01" },
  { kind: "drop", objectId },
  { kind: "put", objectId, containerId },
  swingTest.act,
  { kind: "moved", spaceId: "beacon.gallery" },
  { kind: "sensed", sense: "listen" },
  { kind: "skill", test: "swing", result: "poor" },
  { kind: "skill", test: "swing", result: "fair" },
];
function declare(policy: Policy, turns: boolean, needs: object[]) {
  return {
    ...policy,
    holdings: [
      {
        id: "keys",
        stream: "weather",
        pieces: [{ id: "key", name: "Key" }],
        deal: 1,
        outside: "nothing",
      },
    ],
    games: [
      {
        id: "climb",
        name: "Climb",
        about: "Climb.",
        players: { min: 1, max: 2 },
        start: { on: "players" },
        tests: [swingTest],
        needs,
        ...(turns && {
          turns: {
            acts: ["take", "drop"],
            pieces: ["beacon.axe-01"],
            leaveOnExit: false,
            phases: [{ id: "choose", rule: "ordered", end: { count: 1 } }],
          },
        }),
        endings: [
          {
            id: "top",
            name: "Top",
            how: "Climb.",
            says: "Up.",
            when: { is: "player-in", space: "beacon.tower" },
            result: "win",
          },
        ],
      },
    ],
  };
}
it.each([false, true])("refuses only the player who passed the key (turns %s)", async (turns) => {
  const world = await living((policy) =>
    declare(
      {
        ...policy,
        entities: policy.entities.map((item) =>
          item.id === "beacon.glass" ? { ...item, discoverBy: "listen" as const } : item,
        ),
      },
      turns,
      acts.map((when) => ({ when, piece: "key", refusal: `Key required for ${when.kind}.` })),
    ),
  );
  for (const who of ["ada", "bo"] as const) expect((await world.join(who)).code).toBeUndefined();
  const send = (type: string, payload: object) => world.act("ada", type, payload);
  const listen = { action: { kind: "listen" } };
  const pass = { action: { kind: "pass", pieceId: "key", personId: PLAYERS.bo } };
  for (const [type, payload] of [
    ["visitor.commons", { action: { kind: "game-start", game: "climb" } }],
    ["visitor.sense", listen],
    ["visitor.mobility", { action: { kind: "pickup", objectId } }],
    ["visitor.commons", pass],
  ] as const)
    expect((await send(type, payload)).code).toBeUndefined();
  const use = { use: "strike", toolId: objectId, targetId };
  const before = world.state();
  const clock = createTimelineClockPolicy(
    {
      epoch: world.now(),
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
      time: "play",
    },
    world.now(),
    0n,
  );
  for (const [kind, type, payload] of [
    ["pickup", "visitor.mobility", { action: acts[0] }],
    ["drop", "visitor.mobility", { action: acts[1] }],
    ["put", "visitor.mobility", { action: { kind: "placeInContainer", objectId, containerId } }],
    // A plain swing defaults to fair, while a good claim reaches the underlying use requirement.
    ["skill", "visitor.use", use],
    ["moved", "visitor.move", { exit: "north" }],
    ["sensed", "visitor.sense", listen],
    [
      "skill",
      "visitor.try",
      { gameId: "game-1", type: "visitor.use", action: use, result: "poor" },
    ],
    ["use", "visitor.try", { gameId: "game-1", type: "visitor.use", action: use, result: "good" }],
  ] as const) {
    const answer = await world.act("ada", type, payload, clock);
    expect(answer.refusal).toMatchObject({
      code: "needs-piece",
      reason: `Key required for ${kind}.`,
    });
    expect(answer.events).toEqual([]);
    expect(answer.append.perceptions).toBeUndefined();
    expect(answer.clock).toBeUndefined();
    expect(world.state()).toEqual(before);
  }
});
it("rejects unknown needs at the pack boundary", async () => {
  for (const [piece, when, field] of [
    ["absent", acts[0], "piece"],
    ["key", { kind: "moved", spaceId: "absent" }, "when.spaceId"],
    ["key", { kind: "put", objectId, containerId: "absent" }, "when.containerId"],
    ["key", { kind: "put", objectId, containerId: targetId }, "when.containerId"],
    ["key", { kind: "pickup", objectId: targetId }, "when.objectId"],
    ["key", { kind: "skill", test: "absent", result: "poor" }, "when.test"],
    ["key", { kind: "sensed", sense: "absent" }, "when.sense"],
    ["key", { kind: "use", use: "open", targetId }, "when.use"],
    ["key", { kind: "absent" }, "when.kind"],
  ] as const)
    await expect(
      living((policy) => declare(policy, false, [{ when, piece, refusal: "No." }])),
    ).rejects.toThrow(`needs[0].${field}`);
});

it("refuses a crossing before the player departs for another place", async () => {
  const spaceId = "beacon.gallery";
  const world = await living((policy) =>
    declare(policy, false, [
      { when: { kind: "moved", spaceId }, piece: "key", refusal: "Show your key." },
    ]),
  );
  world.separate(spaceId);
  for (const who of ["ada", "bo"] as const) expect((await world.join(who)).code).toBeUndefined();
  for (const action of [
    { kind: "game-start", game: "climb" },
    { kind: "pass", pieceId: "key", personId: PLAYERS.bo },
  ])
    expect((await world.act("ada", "visitor.commons", { action })).code).toBeUndefined();
  const before = world.state();
  const answer = await world.act("ada", "visitor.move", { exit: "north" });
  expect(answer.refusal).toMatchObject({ code: "needs-piece", reason: "Show your key." });
  expect(answer.events).toEqual([]);
  expect(answer.append.perceptions).toBeUndefined();
  expect(world.state()).toEqual(before);
});

type World = Awaited<ReturnType<typeof living>>;
const need = (when: object, refusal: string) => ({ when, piece: "key", refusal });
async function start(world: World) {
  for (const who of ["ada", "bo"] as const) expect((await world.join(who)).code).toBeUndefined();
  const result = await world.act("ada", "visitor.commons", {
    action: { kind: "game-start", game: "climb" },
  });
  expect(result.code).toBeUndefined();
}
async function passKey(world: World) {
  expect(
    (
      await world.act("ada", "visitor.commons", {
        action: { kind: "pass", pieceId: "key", personId: PLAYERS.bo },
      })
    ).code,
  ).toBeUndefined();
}
async function blocked(
  world: World,
  reason: string,
  type: string,
  payload: object,
  choose?: Parameters<World["act"]>[6],
) {
  const before = world.state();
  let answer = await world.act("ada", type, payload, undefined, undefined, undefined, choose);
  if (answer.code === "confirmation-required")
    answer = await world.act("ada", type, { ...payload, confirmCommandId: answer.commandId });
  expect(answer.refusal).toMatchObject({ code: "needs-piece", reason });
  expect(answer.events).toEqual([]);
  expect(answer.perceived).toEqual([]);
  expect(world.state()).toEqual(before);
}

it("checks container removal against both take and pickup", async () => {
  const axe = "beacon.axe-01";
  const world = await living((policy) =>
    declare(policy, false, [
      need({ kind: "take", objectId, containerId }, "Unlock."),
      need({ kind: "pickup", objectId: axe }, "Carry."),
    ]),
  );
  await start(world);
  for (const id of [objectId, axe]) {
    for (const action of [
      { kind: "pickup", objectId: id },
      { kind: "placeInContainer", objectId: id, containerId },
    ])
      expect((await world.act("ada", "visitor.mobility", { action })).code).toBeUndefined();
  }
  await passKey(world);
  for (const [id, reason] of [
    [objectId, "Unlock."],
    [axe, "Carry."],
  ] as const)
    await blocked(world, reason, "visitor.mobility", {
      action: { kind: "removeFromContainer", objectId: id, containerId },
    });
  const allowed = await world.act("bo", "visitor.mobility", {
    action: { kind: "removeFromContainer", objectId, containerId },
  });
  expect(allowed.code).toBeUndefined();
  expect(world.thing(objectId)?.heldBy).toMatchObject({ personaId: PLAYERS.bo });
});

it("checks referee effects on the resolved target and discovery sense", async () => {
  const world = await living((policy) => ({
    ...declare(policy, false, [
      need({ kind: "use", use: "strike", targetId }, "Strike."),
      need({ kind: "sensed", sense: "touch" }, "Feel."),
    ]),
    entities: policy.entities.map((item) =>
      item.id === "beacon.chair" ? { ...item, discoverBy: "touch" } : item,
    ),
    stateConditions: [
      {
        entityId: "beacon.chair",
        state: "found",
        actions: ["touch", "referee"],
        reason: "Feel around.",
      },
    ],
  }));
  await start(world);
  await passKey(world);
  await blocked(
    world,
    "Strike.",
    "visitor.referee",
    { action: "Scratch the desk with the hammer." },
    (request) =>
      request.offers?.find(
        (offer) =>
          offer.kind === "mark" &&
          offer.grade === 1 &&
          "targetId" in offer &&
          offer.targetId === targetId,
      ),
  );
  await blocked(
    world,
    "Feel.",
    "visitor.referee",
    { action: "Feel around for a seat." },
    (request) => request.offers?.find((offer) => offer.kind === "found"),
  );
});

it("checks referee effects against named found actions before discoverBy", async () => {
  const setup = (policy: Policy, actions: string[], sense: string) => ({
    ...declare(policy, false, [need({ kind: "sensed", sense }, "Show the key.")]),
    entities: policy.entities.map((item) =>
      item.id === "beacon.chair" ? { ...item, discoverBy: "touch" } : item,
    ),
    stateConditions: [
      { entityId: "beacon.chair", state: "found", actions, reason: "Find the chair." },
    ],
  });
  const named = ["smell", "listen", "referee"];
  for (const [actions, sense] of [
    [named, "listen"],
    [["referee"], "touch"],
  ] as const) {
    const world = await living((policy) => setup(policy, [...actions], sense));
    await start(world);
    await passKey(world);
    if (sense === "listen")
      await blocked(world, "Show the key.", "visitor.sense", { action: { kind: sense } });
    await blocked(
      world,
      "Show the key.",
      "visitor.referee",
      { action: "Search for a seat." },
      (request) => request.offers?.find((offer) => offer.kind === "found"),
    );
  }
  await expect(living((policy) => setup(policy, named, "touch"))).rejects.toThrow(
    "needs[0].when.sense",
  );
});

it("checks additional uses on a physical-only strike target", async () => {
  const targetId = "beacon.chair";
  const source = await editVisitorPolicy(await chairSource({}), (policy) =>
    declare(policy, false, [need({ kind: "use", use: "strike", targetId }, "Bring the key.")]),
  );
  const world = await living(source);
  await start(world);
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId } })).code,
  ).toBeUndefined();
  await passKey(world);
  await blocked(world, "Bring the key.", "visitor.use", {
    action: { kind: "hit", toolId: objectId, targetId },
  });
});

it("checks unused needs after proposed physical facts are available", async () => {
  const targetId = containerId;
  const source = await editVisitorPolicy(await chairSource({}), (policy) =>
    declare(policy, false, [need({ kind: "use", use: "hit", targetId }, "Bring the key.")]),
  );
  const authored = source.manifest.facts.filter(
    (row: PlainFactRecord) => row.subject !== targetId || row.fact !== "mass",
  );
  source.manifest.facts = authored.filter(
    (row: PlainFactRecord) => row.subject !== targetId || row.fact !== "material",
  );
  const build = (values: Record<string, string | number>) =>
    buildWorldPack(source, {
      ...createSimulatorPackPorts({ sha256: sha256Hex }),
      factProposal: {
        budget: source.manifest.actors.length,
        propose: async ({ subject }) =>
          subject === targetId
            ? { kind: "proposed", values }
            : { kind: "failed", code: "no-answer" },
      },
    });
  for (const values of [{ mass: 6000 }, { mass: 6000, material: "oak" }] as const) {
    expect(await build(values)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: expect.stringContaining("needs[0].when.use") },
    });
  }
  source.manifest.facts = authored;
  const built = await build({ mass: 6000 });
  expect(built.ok).toBe(true);
  if (built.ok)
    expect(built.value.facts).toContainEqual({
      subject: targetId,
      fact: "mass",
      status: "proposed",
      value: 6000,
    });
});

it("checks additional uses and applies strike to a physical hit", async () => {
  const who = "beacon.master",
    chair = "beacon.chair",
    axe = "beacon.axe-01";
  const source = await chairSource({}, [
    { subject: objectId, fact: "serves", value: "lead", status: "confirmed" },
    { subject: axe, fact: "serves", value: "bandage", status: "confirmed" },
    { subject: chair, fact: "food", value: "fruit", status: "confirmed" },
    { subject: "beacon.keeper-kind", fact: "eats", value: ["fruit"], status: "confirmed" },
    { subject: "beacon.keeper-kind", fact: "led", value: "comes", status: "confirmed" },
  ]);
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...declare(
        policy,
        false,
        [
          ["hit", chair],
          ["strike", targetId],
          ["mend", targetId],
          ["tear", axe],
          ["feed", who],
          ["bind", who],
          ["lead", who],
        ].map(([use, targetId]) => need({ kind: "use", use, targetId }, `Need ${use}.`)),
      ),
      entities: policy.entities.map((item) =>
        item.id === axe ? { ...item, media: { kind: "recording", transcript: "A song." } } : item,
      ),
    })),
  );
  await start(world);
  for (const id of [objectId, axe])
    expect(
      (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: id } }))
        .code,
    ).toBeUndefined();
  await passKey(world);
  for (const [id, reason] of [
    [chair, "Need hit."],
    [targetId, "Need strike."],
  ] as const)
    await blocked(world, reason, "visitor.use", {
      action: { kind: "hit", toolId: objectId, targetId: id },
    });
  await blocked(world, "Need mend.", "visitor.use", {
    action: { kind: "mend", toolId: objectId, targetId, materialId: chair },
  });
  await blocked(world, "Need tear.", "visitor.tear", { target: axe });
  world.set((state) => ({
    ...state,
    entities: state.entities.map((item) =>
      item.objectId === who
        ? {
            ...item,
            useCondition: { mark: 1 },
            ...(item.actor && {
              actor: {
                ...item.actor,
                meters: item.actor.meters.map((m) =>
                  m.relief === "food" ? { ...m, value: 5000 } : m,
                ),
              },
            }),
          }
        : item,
    ),
  }));
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: chair } }))
      .code,
  ).toBeUndefined();
  for (const [use, toolId] of [
    ["lead", objectId],
    ["feed", chair],
    ["bind", axe],
  ])
    await blocked(world, `Need ${use}.`, "visitor.use", { use, toolId, targetId: who });
});

it("rejects unused needs at the offending field", async () => {
  for (const [when, field] of [
    ...["light", "extinguish", "listen", "touch", "taste", "smell"].map(
      (sense) => [{ kind: "sensed", sense }, "sense"] as const,
    ),
    [{ kind: "take", objectId, containerId: targetId }, "containerId"],
    [{ kind: "take", objectId: targetId, containerId }, "objectId"],
    [{ kind: "use", use: "tear", targetId }, "targetId"],
    ...["lead", "bind", "feed", "mend"].map(
      (use) => [{ kind: "use", use, targetId }, "use"] as const,
    ),
    [{ kind: "use", use: "hit", targetId: containerId }, "use"],
    [{ kind: "use", use: "strike", targetId: containerId }, "use"],
    [{ kind: "use", use: "lead", targetId: "beacon.master" }, "use"],
  ] as const)
    await expect(living((policy) => declare(policy, false, [need(when, "No.")]))).rejects.toThrow(
      `needs[0].when.${field}`,
    );
});

it("checks blows, recipes and meals on amounts, and warns before the last is gone", async () => {
  const source = await chairSource({});
  const { manifest, resources } = source;
  const targetId = containerId;
  const [glass, axe] = ["beacon.glass", "beacon.axe-01"];
  const uses = { targetUses: ["consume"], visitorUses: ["consume"] };
  manifest.facts = manifest.facts.filter(
    (row: PlainFactRecord) => row.subject !== targetId || row.fact !== "mass",
  );
  const chest = "archetypes/chest.json";
  const definition = decodeResource(resources[chest]!, chest) as Json;
  definition.components["clockgrove.resource"] = {
    type: "clockgrove.resource",
    version: 1,
    state: { kind: "basket", quantity: 1 },
  };
  resources[chest] = encodeResource(definition);
  manifest.archetypes.find((row: Json) => row.path === chest).sha256 = await sha256Hex(
    resources[chest],
  );
  const path = "policies/behavior.json";
  const behavior = decodeResource(resources[path]!, path) as Json;
  behavior.policy.amounts = {
    schemaVersion: 1,
    kinds: [
      {
        kind: "basket",
        one: "basket",
        many: "baskets",
        mass: 2000,
        splits: true,
        archetypeId: "beacon.chest-kind@1",
      },
      ...["herb", "tea"].map((kind) => ({
        ...{ kind, one: kind, many: kind, mass: 1, splits: true },
        archetypeId: "beacon.glass-kind@1",
      })),
    ],
    recipes: [
      {
        ...{ id: "tea", name: "Tea", uses: [{ kind: "herb", quantity: 1 }] },
        makes: { kind: "tea", quantity: 1 },
      },
    ],
  };
  resources[path] = encodeResource(behavior);
  manifest.policies.find((row: Json) => row.path === path).sha256 = await sha256Hex(
    resources[path],
  );
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...declare(policy, false, [
        need({ kind: "use", use: "hit", targetId }, "Bring the key."),
        need({ kind: "use", use: "consume", targetId: glass }, "Taste."),
      ]),
      playerNeeds: {},
      entities: policy.entities.map((item) => {
        if (item.id === glass) return { ...item, ...uses, irreversible: true };
        if (item.id === objectId) return { ...item, toolUses: ["strike", "consume"] };
        return item.id === axe ? { ...item, ...uses, protected: true } : item;
      }),
    })),
  );
  await start(world);
  const fill = (id: string, kind: string, quantity: number) =>
    world.set((state) => ({
      ...state,
      visitors: state.visitors!.map((v) => ({ ...v, needs: { ...v.needs!, hunger: 9000 } })),
      entities: state.entities.map((e) =>
        e.objectId === id ? { ...e, resource: { kind, quantity } } : e,
      ),
    }));
  const make = { action: { kind: "amount-make", recipeId: "tea", times: 2 } };
  const eat = { action: { kind: "eat", objectId: glass } };
  const used = { code: "confirmation-required", reason: "This will use up Glass for good." };
  fill(axe, "herb", 2);
  for (const id of [axe, glass])
    await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: id } });
  expect((await world.act("ada", "visitor.commons", make)).code).toBe("sealed");
  fill(glass, "herb", 2);
  expect((await world.act("ada", "visitor.commons", make)).refusal).toMatchObject(used);
  fill(glass, "food", 2);
  expect((await world.act("ada", "visitor.care", eat)).code).toBeUndefined();
  const last = await world.act("ada", "visitor.care", eat);
  expect(last.refusal).toMatchObject(used);
  const confirm = { ...eat, confirmCommandId: last.commandId };
  expect((await world.act("ada", "visitor.care", confirm)).code).toBeUndefined();
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId } })).code,
  ).toBeUndefined();
  await passKey(world);
  fill(glass, "food", 2);
  await blocked(world, "Taste.", "visitor.care", eat);
  fill(glass, "herb", 3);
  await blocked(world, "Taste.", "visitor.commons", make);
  await blocked(world, "Bring the key.", "visitor.use", {
    action: { kind: "hit", toolId: objectId, targetId },
  });
});

it("asks the asker and everyone who lifts together for what the act needs", async () => {
  const chair = "beacon.chair",
    axe = "beacon.axe-01";
  const facts = [objectId, axe].map((subject) => ({ subject, fact: "people", value: 2 }));
  const world = await living(
    (policy) => ({
      ...declare(policy, false, [
        { when: { kind: "pickup", objectId }, friend: true, refusal: "Ask for help." },
        need({ kind: "drop", objectId }, "Keep hold."),
        need({ kind: "pickup", objectId: axe }, "Carry."),
        need({ kind: "pickup", objectId: chair }, "Take."),
      ]),
      carrying: true,
      entities: policy.entities.map((item) =>
        item.id === "beacon.master" ? { ...item, manner: { heeds: ["take"] } } : item,
      ),
    }),
    facts.map((fact) => ({ ...fact, status: "confirmed" })),
  );
  await start(world);
  const commons = (who: "ada" | "bo", action: object) =>
    world.act(who, "visitor.commons", { action });
  await commons("ada", { kind: "game-invite", gameId: "game-1", personaId: PLAYERS.bo });
  await commons("bo", { kind: "game-join", gameId: "game-1" });
  await passKey(world);
  const take = { characterId: "beacon.master", action: { kind: "take", objectId: chair } };
  await blocked(world, "Take.", "visitor.ask", take);
  const yes = (id: string) => ({
    action: { kind: "accept", help: "lift", objectId: id, personId: PLAYERS.bo },
  });
  const lift = (id: string) => commons("bo", { kind: "lift", objectId: id, personId: PLAYERS.ada });
  await lift(axe);
  await blocked(world, "Carry.", "visitor.commons", yes(axe));
  await commons("bo", { kind: "let-go" });
  await lift(objectId);
  const raised = await world.act("ada", "visitor.commons", yes(objectId));
  expect(raised.types).toContain("lift.raised");
  await blocked(world, "Keep hold.", "visitor.commons", { action: { kind: "let-go" } });
  expect((await commons("bo", { kind: "let-go" })).types).toEqual(["lift.set-down"]);
});

it("requires living tools, lessons, empty hands and accepted help on resolved acts", async () => {
  const pickup = { kind: "pickup", objectId: "beacon.axe-01" };
  const world = await living(
    (policy) => ({
      ...declare(policy, false, [
        { when: swingTest.act, tool: objectId, refusal: "Hold the hammer." },
        { when: pickup, skill: "balance", refusal: "Learn balance." },
        { when: pickup, friend: true, refusal: "Ask for help." },
        { when: pickup, emptyHanded: true, refusal: "Free your hands." },
        { when: acts[4], emptyHanded: true, refusal: "Travel light." },
      ]),
      carrying: true,
      knowHow: [
        {
          id: "balance",
          name: "Balance",
          opens: [{ use: "strike", targetId: "beacon.glass" }],
          workedOutBy: { kind: "act", act: "pickup" },
        },
      ],
    }),
    [],
    {},
    undefined,
    undefined,
    true,
  );
  await start(world);
  const commons = (who: "ada" | "bo", action: object) =>
    world.act(who, "visitor.commons", { action: { gameId: "game-1", ...action } });
  expect(
    (await commons("ada", { kind: "game-invite", personaId: PLAYERS.bo })).refusal,
  ).toBeUndefined();
  expect((await commons("bo", { kind: "game-join" })).refusal).toBeUndefined();
  await blocked(world, "Hold the hammer.", "visitor.use", {
    use: "strike",
    toolId: objectId,
    targetId,
  });
  await blocked(
    world,
    "Hold the hammer.",
    "visitor.referee",
    { action: "Scratch the desk with the hammer." },
    (request) =>
      request.offers?.find(
        (offer) =>
          offer.kind === "mark" &&
          offer.grade === 1 &&
          "targetId" in offer &&
          offer.targetId === targetId,
      ),
  );
  await blocked(world, "Learn balance.", "visitor.mobility", { action: pickup });
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId } })).refusal,
  ).toBeUndefined();
  expect(world.body("ada")?.knowHow).toEqual(["balance"]);
  await blocked(world, "Travel light.", "visitor.move", { exit: "north" });
  expect(
    (await world.act("ada", "visitor.use", { use: "strike", toolId: objectId, targetId })).refusal,
  ).toBeUndefined();
  const ask = await world.act("ada", "visitor.commons", {
    action: { kind: "ask-hold", objectId, personId: PLAYERS.bo },
  });
  expect(ask.refusal).toBeUndefined();
  await blocked(world, "Ask for help.", "visitor.mobility", { action: pickup });
  const holdId = world.state().holdsFor![0]!.id;
  expect(
    (await world.act("bo", "visitor.commons", { action: { kind: "accept-hold", holdId } })).refusal,
  ).toBeUndefined();
  // A nonplayer sharing Bo's persona appears before the visitor who accepted.
  const other = {
    ...world.body("bo")!,
    principalId: "other-player" as PrincipalId,
    worldMembershipId: "other-member" as WorldMembershipId,
  };
  world.set((state) => ({ ...state, visitors: [other, ...state.visitors!] }));
  expect((await world.act("ada", "visitor.mobility", { action: pickup })).refusal).toBeUndefined();
  expect(world.thing(pickup.objectId)?.heldBy).toEqual({ kind: "persona", personaId: PLAYERS.ada });
});

it("rejects living needs at the exact field", async () => {
  for (const [field, requirement] of [
    ["tool", { tool: "missing" }],
    ["tool", { tool: targetId }],
    ["skill", { skill: "missing" }],
    ["friend", { friend: true }],
    ["when.kind", { emptyHanded: true, when: { kind: "invented" } }],
  ] as const) {
    await expect(
      living((policy) => {
        const map = declare(policy, false, [{ when: acts[4], refusal: "Stop.", ...requirement }]);
        map.games[0]!.players.max = 1;
        return map;
      }),
    ).rejects.toThrow(`needs[0].${field}`);
  }
});
