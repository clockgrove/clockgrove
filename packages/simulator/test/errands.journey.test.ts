// test-tier: 1
// test-seconds: 2
// test-claim: Workers fetch limited loads, make and deliver across rooms, pause for needs and return home between shifts without losing a round.
// test-reason: Builds and advances three world packs through the simulator.
import { expect, it } from "vitest";
import { errandRooms } from "./fixtures/errand-rooms.js";
import type { Json } from "./fixtures/lamp-hall.js";
import { advance, hall, runOk, scenario } from "./scenario/harness.js";

const hour = 3_600_000n;
const worker = "sec.parent";
const settings = {
  ship: ["sec.store-deck", "sec.dispensary", "sec.ward", "sec.berth", "gauze", "dressing"],
  mine: ["sec.pit", "sec.smelter", "sec.foundry", "sec.bunk", "ore", "ingot"],
  monastery: ["sec.hives", "sec.kitchen", "sec.refectory", "sec.cells", "honey", "cake"],
} as const;

function workshop(
  world: keyof typeof settings,
  mode?: "empty" | "barred" | "blocked" | "round" | "seen" | "carried" | "hungry",
) {
  const [store, shop, destination, home, input, output] = settings[world];
  const empty = mode === "empty";
  const mine = world === "mine";
  const abbey = world === "monastery";
  return hall({
    edit: ({ docs, manifest }) => {
      const read = (path: string) => docs[path] as Json;
      function add(field: string, id: string, doc: Json) {
        const path = `${field}/${id}.json`;
        docs[path] = doc;
        manifest[field].push({ id, path, version: 1 });
      }
      const { policy } = read("policies/behavior.json");
      policy.decisionIntervalMs = read("policies/clock.json").decisionIntervalMs = hour;
      delete policy.ecology;
      delete policy.lifecycle;
      if (!abbey) delete policy.environment;
      else policy.environment.weatherSegments.splice(1);
      const actor = read("actors/parent.json");
      delete actor.lifecycle;

      for (const field of ["actors", "cognitiveSeeds"]) {
        for (const { path } of manifest[field]) delete docs[path];
        manifest[field] = [];
      }
      const needs = read("traits/needs.json").components["clockgrove.actor"].state;
      needs.meters = mine || mode === "hungry" ? [{ ...needs.meters[0], value: 6800 }] : [];
      const place = (id: string, archetype: string, space: string) =>
        add("actors", id, {
          ...actor,
          id,
          archetype: { id: archetype, version: 1 },
          placement: { space: { id: space, version: 1 }, coordinates: [0n, 0n] },
        });
      const start = mode === "seen" ? store : shop;
      place(worker, "sec.keeper", start);
      place("sec.bed", "sec.shed-kind", home);
      manifest.components.push({ type: "clockgrove.containment", version: 1 });
      const container = (kind: string, capacity: number) => ({
        type: "clockgrove.containment",
        version: 1,
        state: { kind, capacity },
      });
      read("archetypes/keeper.json").components["clockgrove.containment"] = container(
        "persona-inventory",
        2,
      );
      function pile(id: string, kind: string, quantity: number, space?: string, capacity?: number) {
        const type = `${id}-kind`;
        add("archetypes", type, {
          id: type,
          version: 1,
          traits: [],
          components: {
            "clockgrove.containment": container("object", 1),
            "clockgrove.resource": {
              type: "clockgrove.resource",
              version: 1,
              state: { kind, quantity, ...(capacity && { capacity }) },
            },
          },
        });
        place(id, type, space ?? start);
        if (!space)
          manifest.seedCommands.push({
            key: id,
            type: "containment.put",
            version: 1,
            payload: { schemaVersion: 1, objectId: id, containerId: worker },
          });
      }
      pile("sec.supply", input, empty ? 0 : 6, store);
      pile("sec.bag", input, 0, undefined, mode === "carried" ? 1 : 2);
      pile("sec.bench", input, 0, shop);
      pile("sec.basket", output, empty ? 1 : 0);
      pile("sec.shelf", output, 0, destination);
      if (mode === "hungry") pile("sec.meal", "food", 1, home);
      if (mine) pile("sec.meal", "food", 1, store);
      if (empty) pile("sec.unknown", input, 7, home);
      policy.amounts = {
        schemaVersion: 1,
        kinds: [input, output].map((kind, i) => ({
          kind,
          one: kind,
          many: `${kind}s`,
          mass: 1,
          splits: true,
          archetypeId: i ? "sec.basket-kind@1" : "sec.bag-kind@1",
        })),
        recipes: [
          {
            id: "make",
            name: "make",
            uses: [{ kind: input, quantity: mine ? 3 : 1 }],
            makes: { kind: output, quantity: 1 },
          },
        ],
      };
      policy.utility.work = {
        schemaVersion: 1,
        reach: 1000,
        weight: 9000,
        turnMs: hour,
        restMs: hour,
        ...(abbey && { hours: { startMs: 0n, endMs: 2n * hour } }),
        kinds: [
          {
            kind: "deliver",
            words: `delivering ${output}`,
            act: "resource.transfer",
            good: output,
            targetObjectId: "sec.shelf",
            urgency: empty ? 5000 : 10000,
          },
          {
            kind: "make",
            words: `making ${output}`,
            act: "amount.make",
            targetObjectId: "sec.bench",
            fromObjectIds: [mode === "carried" ? "sec.bag" : "sec.bench"],
            intoObjectId: "sec.basket",
            recipeId: "make",
            times: 1,
            urgency: 9000,
          },
        ],
        residents: [
          {
            actorId: worker,
            tasks: ["deliver", "make"],
            ...(mode !== "seen" && { supplyObjectIds: ["sec.supply"] }),
            restObjectId: "sec.bed",
          },
        ],
      };
      const visitors = errandRooms(docs, manifest, [shop, store, destination, home], {
        actorId: worker,
        room: home,
      });
      if (mode === "barred")
        visitors.fastenings = [
          {
            id: "sec.hatch",
            kind: "bar",
            on: { spaceId: shop, exit: "store-deck" },
            withstands: 30,
          },
        ];
      if (mode === "blocked") visitors.spaces[1].exits[0].way = { emptyHanded: true };
      if (mode === "round" || mode === "hungry")
        visitors.residentRounds = [
          {
            actorId: worker,
            startSpaceId: shop,
            intervalMs: Number(4n * hour),
            repeat: false,
            steps: [
              { kind: "go", exit: "berth" },
              { kind: "go", exit: "dispensary" },
            ],
          },
        ];
      visitors.mobility.archetypes = ["sec.bag-kind", "sec.basket-kind"].map((id) => ({
        id,
        mobility: "world",
      }));
    },
  });
}
async function run(pack: Awaited<ReturnType<typeof workshop>>, turns: number, live = false) {
  const steps = [
    advance(
      "shift",
      BigInt(turns) * hour - 1n,
      live ? "live" : "fast-forward",
      live ? hour : undefined,
    ),
  ];
  const result = (await runOk({ ...pack, scenario: scenario({ steps }) })).bundle.runs[0]!;
  expect(result.replay.matches).toBe(true);
  const events = result.events as unknown as Json[];
  const state = result.finalState;
  const amounts = (...ids: string[]) =>
    ids.map((id) => state.entities.find((e) => e.objectId === id)!.resource!.quantity);
  const trace = events.flatMap(({ type, payload }) => {
    switch (type) {
      case "character.arrived":
        return [payload.spaceId];
      case "resource.transferred":
        return [`${payload.quantity} to ${payload.toObjectId}`];
      case "amount.made":
        return [`made ${payload.made.quantity}`];
      case "resource.consumed":
        return [`ate ${payload.objectId}`];
      default:
        return [];
    }
  });
  return { state, events, trace, amounts };
}

it("takes only enough gauze for one dressing and delivers it on the dayless ship", async () => {
  const { trace, amounts } = await run(await workshop("ship"), 7);
  expect(trace).toEqual([
    "sec.store-deck",
    "1 to sec.bag",
    "sec.dispensary",
    "1 to sec.bench",
    "made 1",
    "sec.ward",
    "1 to sec.shelf",
  ]);
  expect(amounts("sec.supply", "sec.bag", "sec.bench", "sec.basket", "sec.shelf")).toEqual([
    5, 0, 0, 0, 1,
  ]);
});
it("eats at the pit between lifting ore and returning, then brings just the missing unit", async () => {
  const { trace, amounts } = await run(await workshop("mine"), 12);
  expect(trace).toEqual([
    "sec.pit",
    "2 to sec.bag",
    "ate sec.meal",
    "sec.smelter",
    "2 to sec.bench",
    "sec.pit",
    "1 to sec.bag",
    "sec.smelter",
    "1 to sec.bench",
    "made 1",
    "sec.foundry",
    "1 to sec.shelf",
  ]);
  expect(
    amounts("sec.supply", "sec.bag", "sec.bench", "sec.basket", "sec.shelf", "sec.meal"),
  ).toEqual([3, 0, 0, 0, 1, 0]);
});
it("visits the empty store once and ignores unreported stock", async () => {
  const { trace, amounts } = await run(await workshop("ship", "empty"), 12);
  expect(trace).toEqual(["sec.store-deck", "sec.dispensary", "sec.ward", "1 to sec.shelf"]);
  expect(amounts("sec.supply", "sec.unknown", "sec.shelf")).toEqual([0, 7, 1]);
});
it("goes back to the cells and resumes with the same honey next morning", async () => {
  const pack = await workshop("monastery");
  const { trace, state, events } = await run(pack, 26);
  expect(events.find((e) => e.payload.action?.kind === "rest")?.simulationTime).toBe(4n * hour);
  expect(trace).toEqual([
    "sec.hives",
    "1 to sec.bag",
    "sec.kitchen",
    "sec.cells",
    "sec.kitchen",
    "1 to sec.bench",
  ]);
  expect({ ...state, revision: 0 }).toEqual({ ...(await run(pack, 26, true)).state, revision: 0 });
});
it("waits with the gauze when the only way back requires empty hands", async () => {
  const { trace, amounts, state } = await run(await workshop("ship", "blocked"), 7);
  expect(trace).toEqual(["sec.store-deck", "1 to sec.bag"]);
  expect(amounts("sec.supply", "sec.bag", "sec.bench")).toEqual([5, 1, 0]);
  expect(state.entities.find((e) => e.objectId === "sec.bag")).toMatchObject({
    spaceId: "sec.store-deck",
    containment: { containerId: worker },
  });
});
it("leaves the store untouched behind the barred hatch", async () => {
  const { trace, amounts, state } = await run(await workshop("ship", "barred"), 7);
  expect(trace).toEqual([]);
  expect(amounts("sec.supply", "sec.shelf")).toEqual([6, 0]);
  expect(state.entities.find((e) => e.objectId === worker)?.spaceId).toBe("sec.dispensary");
});
it("keeps both steps of the round alongside work", async () => {
  const pack = await workshop("ship", "round");
  const { events, state, trace } = await run(pack, 18);
  expect(events.filter((e) => e.type === "resident.stepped").map((e) => e.payload.index)).toEqual([
    1, 0,
  ]);
  expect(trace).toContain("1 to sec.shelf");
  expect({ ...state, revision: 0 }).toEqual({ ...(await run(pack, 18, true)).state, revision: 0 });
});
it("remembers the gauze it saw before learning the recipe shortage", async () => {
  const { trace } = await run(await workshop("ship", "seen"), 3);
  expect(trace).toEqual(["sec.dispensary", "sec.store-deck", "1 to sec.bag"]);
});

it("eats in the berth between round steps", async () => {
  const { trace, events } = await run(await workshop("ship", "hungry"), 9);
  expect(trace).toEqual([
    "sec.store-deck",
    "1 to sec.bag",
    "sec.dispensary",
    "1 to sec.bench",
    "sec.berth",
    "ate sec.meal",
    "sec.dispensary",
  ]);
  expect(events.filter((e) => e.type === "resident.stepped").map((e) => e.payload.index)).toEqual([
    1, 0,
  ]);
});

it("returns with a full bag used directly in the recipe", async () => {
  const { trace, amounts } = await run(await workshop("ship", "carried"), 6);
  expect(trace).toEqual([
    "sec.store-deck",
    "1 to sec.bag",
    "sec.dispensary",
    "made 1",
    "sec.ward",
    "1 to sec.shelf",
  ]);
  expect(amounts("sec.supply", "sec.bag", "sec.bench", "sec.basket", "sec.shelf")).toEqual([
    5, 0, 0, 0, 1,
  ]);
});
