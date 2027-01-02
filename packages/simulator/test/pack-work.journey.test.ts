// test-tier: 1
// test-seconds: 1
// test-claim: A dayless ship runs a full shift on a recipe alone. A town baker and trader use their own goods, worth and reserves.
// test-reason: Builds and runs two world packs.
import { expect, it } from "vitest";
import type { Json } from "./fixtures/lamp-hall.js";
import { advance, hall, runOk, SECTION_EPOCH, scenario } from "./scenario/harness.js";

const hour = 3_600_000n;
const until = (turn: number) =>
  advance(`turn-${turn}`, SECTION_EPOCH + BigInt(turn) * hour, "fast-forward");
const worker = "sec.parent";
const trader = "sec.child";

async function workshop(town: boolean, steps: Json[]) {
  const [input, output, kind] = town
    ? ["flour", "loaf", "bake"]
    : ["cell", "charge", "power-reactor"];
  const pack = await hall({
    edit: ({ docs, manifest }) => {
      const read = (path: string) => docs[path] as Json;
      const { policy } = read("policies/behavior.json");
      policy.decisionIntervalMs = hour;
      read("policies/clock.json").decisionIntervalMs = hour;
      delete policy.ecology;
      delete policy.lifecycle;
      if (!town) delete policy.environment;
      for (const actor of ["parent", "child"]) delete read(`actors/${actor}.json`).lifecycle;
      read("traits/needs.json").components["clockgrove.actor"].state.meters = [];
      for (const { path } of manifest.cognitiveSeeds) delete docs[path];
      manifest.cognitiveSeeds = [];
      const good = (kind: string, archetypeId: string) => ({
        kind,
        one: kind,
        many: `${kind}s`,
        mass: 1,
        splits: true,
        archetypeId,
      });
      policy.amounts = {
        schemaVersion: 1,
        kinds: [good(input, "sec.crate-kind@1"), good(output, "sec.pond-kind@1")],
        recipes: [
          {
            id: kind,
            name: kind,
            uses: [{ kind: input, quantity: 1 }],
            makes: { kind: output, quantity: 1 },
          },
        ],
      };
      const contents = (name: string, kind: string, quantity: number) => {
        const item = read(`archetypes/${name}.json`);
        item.components["clockgrove.resource"] = {
          type: "clockgrove.resource",
          version: 1,
          state: { kind, quantity },
        };
      };
      contents("crate", input, 30);
      contents("pond", output, 0);
      const work = (policy.utility.work = {
        schemaVersion: 1,
        reach: 1000,
        weight: 5000,
        turnMs: hour,
        restMs: hour,
        kinds: [
          {
            kind,
            words: town ? "baking bread" : "powering the reactor",
            act: "amount.make",
            targetObjectId: "sec.pond",
            fromObjectIds: ["sec.crate"],
            intoObjectId: "sec.pond",
            recipeId: kind,
            times: 1,
            urgency: 9000,
            when: {
              source: "target",
              path: ["resource", "quantity"],
              op: "lt",
              value: town ? 1 : 24,
            },
          },
        ],
        residents: [{ actorId: worker, tasks: [kind] }],
      } as Json);
      if (!town) return;
      work.kinds[0].hours = { startMs: hour, endMs: 4n * hour };
      policy.trading = { schemaVersion: 1 };
      work.kinds.push({
        kind: "weigh",
        words: "weighing an offer",
        act: "trade.accept",
        urgency: 6000,
      });
      work.residents.unshift({
        actorId: trader,
        tasks: ["weigh"],
        goods: {
          worth: { flour: 1, loaf: 3 },
          keeps: { flour: 4, loaf: 0 },
          things: [
            { archetypeId: "sec.pond-kind@1", worth: 5, keeps: 0 },
            { archetypeId: "sec.sprout-kind@1", worth: 1, keeps: 1 },
          ],
        },
      });
      manifest.capabilities = [
        {
          id: "town.offer",
          kind: "influence",
          version: 1,
          commands: [{ actorField: "actorId", type: "trade.offer", version: 1 }],
        },
      ];
      read("actors/parent.json").capabilities = [{ id: "town.offer", version: 1 }];
      manifest.components.push({ type: "clockgrove.containment", version: 1 });
      const container = (name: string, state: Json) => {
        read(`archetypes/${name}.json`).components["clockgrove.containment"] = {
          type: "clockgrove.containment",
          version: 1,
          state,
        };
      };
      container("keeper", { kind: "persona-inventory", capacity: 2 });
      delete read("archetypes/shed.json").components["clockgrove.shelter"];
      contents("shed", input, 8);
      contents("sprout", output, 0);
      for (const name of ["crate", "pond", "shed", "sprout"]) {
        container(name, { kind: "object", capacity: 1 });
        manifest.seedCommands.push({
          key: `town.carry-${name}`,
          type: "containment.put",
          version: 1,
          payload: {
            schemaVersion: 1,
            objectId: `sec.${name}`,
            containerId: ["crate", "pond"].includes(name) ? worker : trader,
          },
        });
      }
    },
  });
  const result = await runOk({ ...pack, scenario: scenario({ steps }) });
  const run = result.bundle.runs[0]!;
  expect(run.replay.matches).toBe(true);
  return run.events as unknown as Json[];
}

it("powers a reactor for 24 turns, then stops at its declared charge without a day cycle", async () => {
  const events = await workshop(false, [until(25)]);
  const made = events.filter((e) => e.type === "amount.made");
  expect(made.map((e) => [e.simulationTime, e.payload.made.quantity])).toEqual(
    Array.from({ length: 24 }, (_, i) => [SECTION_EPOCH + BigInt(i) * hour, 1]),
  );
  expect(
    events.find((e) => e.payload.action?.kind === "power-reactor")?.payload.action,
  ).toMatchObject({ targetObjectId: "sec.pond", words: "powering the reactor" });
});

it("the trader pays for bread only at its price and with flour it can spare", async () => {
  const ask = (quantity: number) => ({
    kind: "command",
    type: "trade.offer",
    key: `ask-${quantity}`,
    version: 1,
    via: { actor: worker, capability: "town.offer@1" },
    payload: {
      tradeId: `sale-${quantity}`,
      actorId: worker,
      toActorId: trader,
      give: { kind: "loaf", quantity: 1, objectId: "sec.pond" },
      want: { kind: "flour", quantity, objectId: "sec.shed" },
      receiveObjectId: "sec.crate",
    },
  });
  const events = await workshop(true, [
    until(1),
    ask(4),
    until(2),
    ask(2),
    until(3),
    ask(3),
    until(4),
    {
      ...ask(1),
      key: "keep",
      payload: {
        actorId: worker,
        toActorId: trader,
        tradeId: "keep-jar",
        give: { objectId: "sec.pond" },
        want: { objectId: "sec.sprout" },
      },
    },
    until(5),
    { ...ask(1), payload: { ...ask(1).payload, give: { objectId: "sec.pond" } } },
    until(6),
  ]);
  expect(events.filter((e) => e.type === "amount.made").map((e) => e.simulationTime)).toEqual([
    hour,
    3n * hour,
  ]);
  expect(
    events
      .filter((e) => e.type === "trade.settled" || e.type === "trade.declined")
      .map((e) => [e.payload.tradeId, e.type]),
  ).toEqual([
    ["sale-4", "trade.declined"],
    ["sale-2", "trade.settled"],
    ["sale-3", "trade.declined"],
    ["keep-jar", "trade.declined"],
    ["sale-1", "trade.settled"],
  ]);
});
