// test-tier: 1 (30s)
// test-reason: Starts living worlds from three validated packs
// test-seconds: 3
// test-claim: A place, a held tool and bare hands can trigger distinct authored uses with journaled effects, points and confirmation.
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import {
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
} from "../../world-pack-sdk/src/index.js";
import { living } from "./living-lighthouse.js";

const hall = "beacon.hall";
const desk = "beacon.desk";
const brush = "beacon.hammer";

it("docks only at the shuttle bay and waits for the pilot's confirmation", async () => {
  const bay = "beacon.gallery";
  const world = await living((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) =>
      room.id === bay ? { ...room, name: "Shuttle bay" } : room,
    ),
    uses: [
      {
        name: "dock",
        spaceId: bay,
        before: "Dock the shuttle",
        after: "The airlock seals.",
        irreversible: true,
      },
    ],
  }));
  await world.join("ada");
  const dock = (targetId: string, confirmCommandId?: string) =>
    world.act("ada", "visitor.use", {
      use: "dock",
      targetId,
      ...(confirmCommandId && { confirmCommandId }),
    });
  expect((await dock(hall)).events).toEqual([]);
  expect((await dock(bay)).events).toEqual([]);
  expect((await world.act("ada", "visitor.move", { exit: "north" })).code).toBeUndefined();
  const warning = await dock(bay);
  expect(warning.code).toBe("confirmation-required");
  expect(warning.events).toEqual([]);
  const result = await dock(bay, warning.commandId);
  expect(result.events.find((e) => e.type === "visitor.use")?.payload).toMatchObject({
    use: "dock",
    targetId: bay,
    after: "The airlock seals.",
  });
});

it("awards the detective a clue only for dusting the closed case with a held brush", async () => {
  const world = await living(
    (policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === brush
          ? { ...item, name: "Print brush" }
          : item.id === desk
            ? { ...item, name: "Evidence case" }
            : item,
      ),
      uses: [
        {
          name: "dust",
          before: "Dust the case for prints",
          after: "A bloody fingerprint appears.",
          targetId: desk,
          tools: [brush],
          held: true,
          requires: "closed",
          opens: true,
        },
      ],
      stateConditions: [
        { entityId: desk, state: "opened", actions: ["dust"], reason: "Dust it first." },
      ],
      games: [
        {
          id: "murder",
          name: "Murder at midnight",
          about: "Find the killer.",
          space: hall,
          players: { min: 1, max: 1 },
          start: { on: "world" },
          score: {
            name: "Clues",
            points: [{ id: "print", worth: 3, when: { is: "acted", act: "dust", thing: desk } }],
          },
          endings: [
            {
              id: "escape",
              name: "Escape",
              how: "Go upstairs.",
              says: "You escaped.",
              result: "win",
              when: { is: "player-in", space: "beacon.tower" },
            },
          ],
        },
      ],
    }),
    [],
    {},
    undefined,
    undefined,
    false,
    true,
  );
  await world.join("ada");
  const dust = (toolId: string) =>
    world.act("ada", "visitor.use", { targetId: desk, toolId, use: "dust" });
  const clues = () => world.state().games!.open[0]!.players[0]!.score;
  expect((await dust("beacon.glass")).code).toBe("tool-unsupported");
  expect((await dust(brush)).code).toBe("tool-unreachable");
  expect(clues()).toBe(0);
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: brush } }))
      .code,
  ).toBeUndefined();
  const dusted = await dust(brush);
  expect(dusted.code).toBeUndefined();
  expect(dusted.perceived.map(([, type]) => type)).toContain("visitor.use");
  expect(world.thing(desk)?.useCondition?.opened).toBe(true);
  expect(clues()).toBe(3);
  expect((await dust(brush)).code).toBe("state-condition");
  expect(clues()).toBe(3);
});

it("redeems two subway tickets by hand and refuses a short balance", async () => {
  const source = await buildVisitorWorldSource();
  const { manifest, resources } = source;
  const targetId = "beacon.larder";
  for (const [path, entries] of [
    ["policies/behavior.json", manifest.policies],
    ["archetypes/larder.json", manifest.archetypes],
  ] as const) {
    const row = decodeResource(resources[path]!, path) as Json;
    if (row.policy)
      row.policy.amounts = {
        schemaVersion: 1,
        kinds: [
          {
            kind: "ticket",
            one: "ticket",
            many: "tickets",
            mass: 1,
            splits: true,
            archetypeId: "beacon.larder-kind@1",
          },
        ],
      };
    else row.components["clockgrove.resource"].state.kind = "ticket";
    resources[path] = encodeResource(row);
    entries.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(resources[path]);
  }
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === targetId ? { ...item, name: "Subway tickets" } : item,
      ),
      uses: [
        {
          name: "redeem",
          before: "Redeem two tickets",
          after: "Two riders pass.",
          targetId,
          takes: 2,
        },
      ],
    })),
  );
  await world.join("ada");
  const redeem = () => world.act("ada", "visitor.use", { targetId, use: "redeem" });
  expect(world.thing(targetId)?.resource?.quantity).toBe(3);
  expect((await redeem()).code).toBeUndefined();
  expect(world.thing(targetId)?.resource?.quantity).toBe(1);
  expect((await redeem()).code).toBe("state-condition");
  expect(world.thing(targetId)?.resource?.quantity).toBe(1);
});

it("reports a reserved use and a tool that would have to act on itself", async () => {
  const source = await buildVisitorWorldSource();
  const path = "policies/visitors.json";
  const policy = decodeResource(source.resources[path]!, path) as Json;
  const check = (extra: object) =>
    parseVisitorPolicy({
      ...policy,
      uses: [{ targetId: desk, before: "Dust the case", after: "You find a print.", ...extra }],
    });
  expect(() => check({ name: "strike" })).toThrow(/clashes with a built-in act/);
  expect(() => check({ name: "whistle" })).toThrow(/clashes with a built-in act/);
  expect(() => check({ name: "dust", tools: [desk] })).toThrow(
    /a tool must differ from the target/,
  );
});

it("perceives a passenger scan without recording a shove", async () => {
  const targetId = "beacon.master";
  const world = await living((policy) => ({
    ...policy,
    uses: [{ name: "scan", targetId, before: "Scan the passenger", after: "Identity verified." }],
  }));
  await world.join("ada");
  const scan = await world.act("ada", "visitor.use", { use: "scan", targetId });
  const payload = scan.events.find((event) => event.type === "visitor.use")?.payload;
  expect(payload).toMatchObject({ use: "scan", targetId, after: "Identity verified." });
  expect(payload).not.toHaveProperty("deed");
  expect(scan.perceived.map(([, type]) => type)).toContain("visitor.use");
});
