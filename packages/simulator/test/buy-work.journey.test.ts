// test-tier: 1
// test-seconds: 3
// test-claim: Residents buy perceived affordable goods, fall back to making, eat after hours and sustain a closed production cycle for ten days.
// test-reason: Builds and runs station, desert and fair packs and replays their journals.
import { expect, it } from "vitest";
import { errandRooms } from "./fixtures/errand-rooms.js";
import type { Json } from "./fixtures/lamp-hall.js";
import { advance, hall, runOk, SECTION_EPOCH, scenario } from "./scenario/harness.js";

const hour = 3600000n;
const day = 24n * hour;
const people = ["sec.a", "sec.b", "sec.c"];
type Options = {
  abroad?: "known" | "unknown";
  price?: number;
  other?: number;
  cash?: number;
  stock?: number;
  full?: boolean;
  far?: "seller" | "stock";
  omitMoney?: boolean;
};
function market(money: "ration-credit" | "salt" | "ticket", options: Options = {}) {
  const cycle = money === "ration-credit";
  const hungry = money === "ticket";
  const outputs = cycle
    ? ["oxygen", "fuel", "charge"]
    : ["pot", hungry ? "food" : "bread", "bread"];
  return hall({
    edit: ({ docs, manifest }) => {
      const read = (path: string) => docs[path] as Json;
      const { policy } = read("policies/behavior.json");
      policy.decisionIntervalMs = read("policies/clock.json").decisionIntervalMs = hour;
      delete policy.ecology;
      delete policy.lifecycle;
      policy.environment.weatherSegments.splice(1);
      policy.utility.perceptionRange = 100n;
      const needs = read("traits/needs.json").components["clockgrove.actor"].state;
      needs.meters = hungry ? [{ ...needs.meters[0], value: 8000 }] : [];
      const template = read("actors/parent.json");
      delete template.lifecycle;
      for (const field of ["actors", "cognitiveSeeds"]) {
        for (const { path } of manifest[field]) delete docs[path];
        manifest[field] = [];
      }
      manifest.components.push({ type: "clockgrove.containment", version: 1 });
      const container = (kind: string, capacity: number) => ({
        type: "clockgrove.containment",
        version: 1,
        state: { kind, capacity },
      });
      read("archetypes/keeper.json").components["clockgrove.containment"] = container(
        "persona-inventory",
        4,
      );
      const kinds: Json[] = [],
        recipes: Json[] = [],
        listings: Json[] = [],
        residents: Json[] = [];
      policy.amounts = { schemaVersion: 1, kinds, recipes };
      policy.shops = { schemaVersion: 1, money, listings };
      const jobs: Json[] = [
        { kind: "buy", words: "buying supplies", act: "shop.pay", urgency: 9000 },
      ];
      policy.utility.work = {
        schemaVersion: 1,
        reach: 1000,
        weight: 9000,
        turnMs: cycle ? day / 2n : hour,
        restMs: hour,
        kinds: jobs,
        residents,
        ...(hungry && { hours: { startMs: 10n * hour, endMs: 14n * hour } }),
      };
      function add(field: string, doc: Json) {
        const path = field + "/" + doc.id + ".json";
        docs[path] = doc;
        manifest[field].push({ id: doc.id, path, version: 1 });
      }
      if (hungry) {
        const vendor = structuredClone(read("archetypes/keeper.json"));
        vendor.id = "sec.vendor";
        vendor.traits = [];
        vendor.components["clockgrove.actor"] = {
          type: "clockgrove.actor",
          version: 1,
          state: { integratedAt: 0n, meters: [] },
        };
        add("archetypes", vendor);
      }
      for (const [i, actorId] of people.entries()) {
        const far = { ...template.placement, coordinates: [500n, 20n] };
        const nearby =
          options.other && i === 2
            ? { ...template.placement, coordinates: [15n, 20n] }
            : template.placement;
        const placement = options.far === "seller" && i === 1 ? far : nearby;
        add("actors", {
          ...template,
          id: actorId,
          placement,
          archetype: hungry && i !== 0 ? { id: "sec.vendor", version: 1 } : template.archetype,
        });
        function carry(name: string, kind: string, quantity: number, full = false) {
          const id = actorId + "-" + name;
          const archetype = id + "-kind";
          add("archetypes", {
            id: archetype,
            version: 1,
            traits: [],
            components: {
              "clockgrove.containment": container("object", 1),
              "clockgrove.resource": {
                type: "clockgrove.resource",
                version: 1,
                state: { kind, quantity, ...(full && { capacity: quantity }) },
              },
            },
          });
          add("actors", {
            ...template,
            id,
            placement: options.far === "stock" && i === 1 && name === "stock" ? far : nearby,
            archetype: { id: archetype, version: 1 },
          });
          manifest.seedCommands.push({
            key: id,
            type: "containment.put",
            version: 1,
            payload: { schemaVersion: 1, objectId: id, containerId: actorId },
          });
          if (kind !== "food" && !kinds.some((k) => k.kind === kind))
            kinds.push({
              kind,
              one: kind,
              many: kind + "s",
              mass: 1,
              splits: true,
              archetypeId: archetype + "@1",
            });
          return id;
        }
        const output = outputs[i]!;
        const input = outputs[(i + 1) % 3]!;
        const tillId = carry("cash", money, i === 0 ? (options.cash ?? 10) : 10);
        const stockId = carry(
          "stock",
          output,
          cycle ? 1 : i === 1 ? (options.stock ?? 3) : i === 2 ? 3 : 0,
        );
        if (cycle || i === 1 || (i === 2 && options.other))
          listings.push({
            actorId,
            stockId,
            tillId,
            unitPrice: i === 2 && !cycle ? options.other : (options.price ?? 3),
          });
        if (!cycle && i !== 0) continue;
        const receive = carry("bag", input, options.full ? 1 : 0, options.full);
        const tasks = ["buy"];
        if (!hungry) {
          const kind = "make-" + i;
          tasks.push(kind);
          const source = cycle ? input : "clay";
          recipes.push({
            id: kind,
            name: kind,
            uses: [{ kind: source, quantity: 1 }],
            makes: { kind: output, quantity: 1 },
          });
          jobs.push({
            kind,
            words: "making " + output,
            act: "amount.make",
            targetObjectId: stockId,
            intoObjectId: stockId,
            fromObjectIds: [cycle ? receive : carry("raw", source, 4)],
            recipeId: kind,
            times: 1,
            urgency: 5000,
          });
        }
        residents.push({
          ...(options.abroad === "known" && { sellerObjectIds: ["sec.b"] }),
          actorId,
          tasks,
          goods: {
            worth: { [input]: 8, ...(!options.omitMoney && { [money]: 2 }) },
            keeps: {
              [input]: hungry ? 0 : options.full ? 2 : 1,
              ...(!options.omitMoney && { [money]: 4 }),
            },
          },
        });
      }
      if (options.abroad) {
        const map = errandRooms(docs, manifest, ["sec.ship", "sec.market"]);
        map.mobility.archetypes = manifest.actors.flatMap(({ path }: Json) => {
          const entity = read(path);
          entity.placement = {
            ...entity.placement,
            space: { id: entity.id.startsWith("sec.b") ? "sec.market" : "sec.ship", version: 1 },
          };
          return entity.id.includes("-") ? [{ id: entity.archetype.id, mobility: "world" }] : [];
        });
      }
    },
  });
}
async function run(pack: Awaited<ReturnType<typeof market>>, duration: bigint, live = false) {
  const steps = [
    advance(
      "span",
      SECTION_EPOCH + duration - 1n,
      live ? "live" : "fast-forward",
      live ? hour : undefined,
    ),
  ];
  const result = (await runOk({ ...pack, scenario: scenario({ steps }) })).bundle.runs[0]!;
  expect(result.replay.matches).toBe(true);
  const events = result.events as unknown as Json[];
  const amount = (id: string) =>
    result.finalState.entities.find((e) => e.objectId === id)!.resource!.quantity;
  return {
    state: result.finalState,
    events,
    amount,
    sales: events.filter((e) => e.type === "shop.paid"),
  };
}

it("pays the cheaper baker once at the posted price", async () => {
  for (const price of [4, 5]) {
    const { sales, amount } = await run(await market("salt", { price, other: 3 }), 2n * hour);
    expect(sales.map((e) => e.payload)).toMatchObject([
      {
        actorId: "sec.a",
        payeeId: "sec.c",
        unitPrice: 3,
        goods: { kind: "bread", quantity: 1, fromObjectId: "sec.c-stock", toObjectId: "sec.a-bag" },
        money: { kind: "salt", quantity: 3, fromObjectId: "sec.a-cash", toObjectId: "sec.c-cash" },
      },
    ]);
    expect(["sec.a-cash", "sec.c-cash", "sec.a-bag", "sec.c-stock"].map(amount)).toEqual([
      7, 13, 1, 2,
    ]);
  }
  await expect(market("salt", { omitMoney: true })).rejects.toThrow("shop currency");
});
it("makes pots when bread is overpriced, unseen, unaffordable, sold out or won't fit", async () => {
  for (const options of [
    { price: 5 },
    { far: "seller" },
    { far: "stock" },
    { cash: 6 },
    { stock: 0 },
    { full: true },
  ] satisfies Options[]) {
    const { sales, amount, events } = await run(await market("salt", options), 3n * hour);
    expect(sales, JSON.stringify(options)).toEqual([]);
    expect(events.filter((e) => e.payload.action?.kind === "buy")).toEqual([]);
    expect(
      ["sec.a-cash", "sec.b-cash", "sec.a-bag", "sec.b-stock", "sec.a-stock"].map(amount),
    ).toEqual([options.cash ?? 10, 10, options.full ? 1 : 0, options.stock ?? 3, 3]);
  }
});
it("spends tickets before opening and eats the purchased food despite keeping none", async () => {
  const { sales, events } = await run(await market("ticket", { cash: 7 }), 3n * hour);
  expect(sales.map((e) => e.payload.goods.kind)).toEqual(["food"]);
  expect(
    events
      .slice(events.indexOf(sales[0]!) + 1)
      .filter((e) => e.type === "resource.consumed")
      .map((e) => e.payload),
  ).toContainEqual(
    expect.objectContaining({ objectId: "sec.a-bag", consumerId: "sec.a", quantity: 1 }),
  );
});
it("keeps the station trading for ten days asleep or awake", async () => {
  const pack = await market("ration-credit");
  const sleep = await run(pack, 10n * day);
  const live = await run(pack, 10n * day, true);
  expect({ ...sleep.state, revision: 0 }).toEqual({ ...live.state, revision: 0 });
  expect(sleep.sales).toHaveLength(30);
  expect(sleep.events.filter((e) => e.type === "amount.made")).toHaveLength(30);
  for (let n = 0n; n < 10n; n++) {
    const daily = sleep.sales.filter((e) => (e.simulationTime - SECTION_EPOCH) / day === n);
    for (const id of people) {
      expect(daily.filter((e) => e.payload.actorId === id)).toHaveLength(1);
      expect(daily.filter((e) => e.payload.payeeId === id)).toHaveLength(1);
    }
  }
  for (const id of people) {
    expect(sleep.amount(id + "-cash")).toBe(10);
  }
});

it("visits a known seller and carries the purchase back to the ship", async () => {
  for (const abroad of ["known", "unknown"] as const) {
    const { events, amount } = await run(await market("salt", { abroad, cash: 7 }), 4n * hour);
    expect(
      events.flatMap((e) =>
        e.type === "character.arrived"
          ? [e.payload.spaceId]
          : e.type === "shop.paid"
            ? [e.payload.payeeId]
            : [],
      ),
    ).toEqual(abroad === "known" ? ["sec.market", "sec.b", "sec.ship"] : []);
    expect(["sec.a-cash", "sec.b-cash", "sec.a-bag", "sec.b-stock"].map(amount)).toEqual(
      abroad === "known" ? [4, 13, 1, 2] : [7, 10, 0, 3],
    );
  }
});
