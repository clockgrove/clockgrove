// test-tier: 1
// test-seconds: 43
// test-claim: Living damage follows broken supports and pieces, with personal gaps and claim and starter reads across undo and recovery. The history tells what residents, weather, use and fire did, to a witness only what they saw, and an exact ID or issued handle never finds a namesake.
// test-reason: Play, journal visibility and restarting the worker need the same PostgreSQL database.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { mover, spatialFixture } from "../../../packages/kernel/test/spatial.scenario.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { DamageHistory } from "../src/damage-history.js";
import { whyComic } from "../src/why-comic.js";
import { pair, poster, scratch, startWorld } from "./guest-shared-world.js";
import { serving } from "./wickerfold-world.js";

it("traces damage only as far as the player knows it", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "damage-history-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  const { toolId, targetId: desk } = pair,
    chair = "beacon.chair",
    axe = "beacon.axe-01",
    board = chair + ".piece-1",
    chest = "beacon.chest";
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { world, call, close, state } = await startWorld(work, worker, true, undefined, {
      database: { fixture, mode: "provision" },
      time: "play",
      steadyWeather: true,
      decisionAndTideIntervalMs: 30000n,
      facts: [
        { subject: "beacon.glass", fact: "heat", value: "burning" },
        { subject: "beacon.glass", fact: "material", value: "paper" },
        ...[
          [axe, 1500, "wood"],
          [chair, 6000, "oak"],
          [chest, 2000, "glass"],
          [desk, 5000, "wood"],
          [toolId, 3000, "iron"],
        ].flatMap(([subject, mass, material]) => [
          { subject, fact: "mass", value: mass },
          { subject, fact: "material", value: material },
        ]),
        { subject: "visitor", fact: "mends", value: ["wood"] },
      ].sort((a, b) => String(a.subject).localeCompare(String(b.subject))),
      elementClasses: [{ material: "paper", class: "tinder", status: "confirmed" }],
      behavior: { ownership: { schemaVersion: 1, belongings: [] } },
      policy: ({ spaces, entities }) => ({
        spaces: spaces.map((room) =>
          room.id === "beacon.hall"
            ? { ...room, dark: true, exits: room.exits.map((exit) => ({ ...exit, lit: true })) }
            : room,
        ),
        entities: entities.map((item) =>
          item.id === toolId ? { ...item, light: { flame: true, heat: true } } : item,
        ),
        livingOnly: true,
        fire: true,
        maximumPlayers: 4,
        structure: [
          { id: chair, part: "post", bears: 30000 },
          { id: desk, part: "panel", restsOn: [chair], bears: 20000 },
          { id: chest, part: "panel", restsOn: [desk], bears: 0 },
        ],
      }),
    });
    const ask = async (name: string, args: object = {}) => {
      const result = await call(name, { ...args });
      expect(result.error, JSON.stringify(result.value.error)).toBe(false);
      return result.value;
    };
    const history = (token: string, thing?: string) =>
      ask("play_why", { token, ...(thing ? { thing } : { damage: true }) });
    const play = async (token: string, action: object) => {
      let { outcome } = await ask("play_act", { token, action });
      if (outcome.confirm)
        ({ outcome } = await ask("play_act", {
          token,
          action: { ...action, confirm: outcome.confirm },
        }));
      expect(outcome).toMatchObject({ status: "committed" });
    };
    const pickup = { kind: "carry", act: "pickup", thingId: toolId };
    const hit = { kind: "hit", toolId, targetId: chair };
    const light = { kind: "light", target: toolId };
    const leave = { kind: "go", exit: "north" };
    let saved;
    try {
      const town = await ask("shared_join");
      await play(town.token, pickup);
      await play(town.token, light);
      expect(
        (await ask("shared_attempt", { token: town.token, text: scratch })).outcome.status,
      ).toBe("committed");
      expect((await history(town.token, desk)).changes).toMatchObject([
        { how: "try", tool: toolId, from: "whole", to: "marked" },
      ]);
      await play(town.token, { ...pickup, thingId: axe });
      await play(town.token, { ...hit, toolId: axe, targetId: desk });
      await play(town.token, leave);
      await play(town.token, { kind: "go", exit: "south" });
      expect((await history(town.token, desk)).shows).toBe("cracked");
      await play(town.token, { kind: "put", objectId: axe, containerId: chest });
      await play(town.token, { ...hit, targetId: desk });
      expect((await history(town.token, chest)).changes).toMatchObject([
        { thing: desk, how: "try", tool: toolId, to: "marked" },
        { thing: desk, how: "blow", tool: axe, from: "marked", to: "cracked" },
        { thing: desk, how: "blow", tool: toolId, from: "cracked", to: "broken" },
        { thing: chest, how: "collapse", after: desk, to: "fallen" },
      ]);
      await play(town.token, { ...hit, targetId: chest });
      expect((await history(town.token, chest)).changes.at(-1)).toMatchObject({
        to: "broken",
        spilled: [axe],
      });
      const starter = await ask("play_start", { entry: "invited", time: "play" });
      const invite = () => ask("play_join", { invitation: starter.invitation });
      const actor = await invite(),
        friend = await invite();
      await play(starter.token, leave);
      const token = actor.token;
      await play(token, pickup);
      await play(token, light);
      await play(token, hit);
      const cracked = await history(token, chair);
      expect(cracked.changes).toMatchObject([
        {
          by: actor.personaId,
          thing: chair,
          tool: toolId,
          from: "whole",
          to: "cracked",
          cause: expect.stringMatching(/^perceived:[0-9a-f]{64}$/u),
        },
      ]);
      await play(token, { ...hit, kind: "mend", materialId: axe });
      expect((await history(token, chair)).changes.at(-1)).toMatchObject({
        how: "mend",
        used: axe,
        thing: chair,
        from: "cracked",
        to: "whole",
      });
      expect((await ask("play_undo", { token })).outcome.status).toBe("committed");
      expect(await history(token, chair)).toEqual(cracked);
      await play(friend.token, leave);
      await play(token, { ...hit, kind: "mend", materialId: axe });
      expect((await history(friend.token, chair)).shows).toBe("cracked");
      await play(token, { ...light, kind: "extinguish" });
      await play(friend.token, { kind: "go", exit: "south" });
      expect(await history(friend.token, chair)).toMatchObject({
        shows: "cracked",
        changes: [expect.objectContaining({ to: "cracked" })],
      });
      await play(token, light);
      const returned = await history(friend.token, chair);
      expect(returned.changes).toEqual([
        expect.objectContaining({ to: "cracked" }),
        { kind: "missed" },
      ]);
      expect(returned.shows).toBe("whole");
      await play(friend.token, leave);
      await play(token, hit);
      await play(token, hit);
      expect(await history(friend.token, chair)).toMatchObject({
        changes: returned.changes,
        shows: returned.shows,
        entries: returned.entries,
      });
      expect((await history(friend.token, board)).changes).toEqual([]);
      const fallen = await history(starter.token, desk);
      expect(fallen.changes.map((c: { to: string }) => c.to)).toEqual([
        "warm",
        "cracked",
        "whole",
        "cracked",
        "broken",
        "fallen",
      ]);
      expect(fallen.changes.at(-1)).toMatchObject({
        after: chair,
        how: "collapse",
        from: "standing",
        thing: desk,
        by: actor.personaId,
        tool: toolId,
      });
      expect((await history(starter.token, chest)).changes).toEqual([
        { ...fallen.changes[0], thing: chest },
        ...fallen.changes.slice(1),
        expect.objectContaining({ thing: chest, after: desk, to: "fallen" }),
      ]);
      expect((await history(token, board)).changes.at(-1)).toMatchObject({
        pieces: expect.arrayContaining([board]),
        thing: chair,
      });
      await play(friend.token, { kind: "go", exit: "south" });
      expect((await history(friend.token, board)).changes).toEqual([{ kind: "missed" }]);
      expect(
        (await ask("shared_commons", { token: friend.token, kind: "own-claim", objectId: board }))
          .outcome.status,
      ).toBe("committed");
      expect((await history(friend.token, board)).changes).toEqual(
        (await history(starter.token, board)).changes,
      );
      const personal = await history(friend.token);
      expect(personal.changes.filter((c: { thing: string }) => c.thing === chair)).toEqual([
        {
          kind: "change",
          thing: chair,
          act: "exposure",
          how: "heat",
          from: "cold",
          to: "warm",
          cause: expect.stringMatching(/^perceived:[0-9a-f]{64}$/u),
        },
        ...(await history(friend.token, board)).changes,
      ]);
      expect(personal.changes).not.toContainEqual(expect.objectContaining({ how: "collapse" }));
      const all = await history(starter.token);
      expect(all.changes).toContainEqual(expect.objectContaining({ how: "burned", to: "ash" }));
      expect(all.changes).toContainEqual(fallen.changes.at(-1));
      const journal = async (body: object) =>
        (await (
          await poster(world.origin)(
            "/v1/runtime/journal",
            { schemaVersion: 1, ...starter.world, ...body },
            world.owner.credential,
          )
        ).json()) as Record<string, unknown>;
      expect(await journal({ replayTo: (await journal({})).journalHead })).toMatchObject({
        replay: { status: "replayed", matchesLive: true },
      });
      expect(await history(starter.token)).toEqual(all);
      saved = { token: starter.token, all };
    } finally {
      await close();
    }
    await serving(
      fixture,
      worker,
      join(work, "lighthouse"),
      state,
    )("resume", async (_, again) => {
      expect((await again("play_why", { token: saved.token, damage: true })).value).toEqual(
        saved.all,
      );
    });
  });
});

type Row = Record<string, unknown>;
type World = { entities: Row[]; elements: { things: Row } };
const item = (id: string, name = id) => ({ id, name, description: id });
const map = {
  entrySpaceId: "zone",
  spaces: [{ ...item("zone"), exits: [] }],
  entities: [item("cook", "Ann"), item("lamp"), item("box"), item("coin", "lamp")],
  amounts: { kinds: [{ kind: "oil", one: "measure", many: "measures", mass: 1 }] },
  fastenings: [{ id: "lid", kind: "latch", on: { entityId: "box" }, fastened: true }],
};
const oil = (quantity: number) => ({ kind: "oil", quantity });
const reader = { principalId: "p", worldMembershipId: "m", personaId: "eve" };

async function played() {
  const containment = { kind: "object", capacity: 4 };
  const { partition } = await spatialFixture([
    mover("cook", [0n, 0n], { conversationMode: "cognitive" }),
    mover("lamp", [0n, 0n], { containment, resource: oil(3), burning: true } as never),
    mover("box", [0n, 0n], { containment } as never),
    mover("coin", [0n, 0n], { containment: { ...containment, containerId: "box" } } as never),
  ]);
  const cold = { wetness: "dry", heat: "cold" };
  const steps: object[] = [];
  let state = {
    ...createWorldState(partition.state),
    visitors: [{ ...reader, spaceId: "zone", crossings: [], discoveries: [] }],
    elements: { fuels: [], things: { lamp: cold, box: cold } },
  } as unknown as World;
  function then(type: string, payload: object, next: Partial<World> | Row) {
    const kernel = !type.startsWith("visitor.");
    const attribution = { personaId: "zed" };
    const event = { type, payload, eventId: `e${steps.length}`, attribution };
    const before = state;
    state = { ...state, ...next };
    steps.push({ event, before, state, kernelEvent: kernel ? { type, payload } : undefined });
  }
  const lamp = (edit: (thing: Row) => Row) => ({
    entities: state.entities.map((t) => (t.objectId === "lamp" ? edit(t) : t)),
  });
  const reading = (id: string, now: Row) => ({
    elements: { ...state.elements, things: { ...state.elements.things, [id]: now } },
  });
  const fall = { objectId: "lamp", how: "fall", from: "whole", to: "cracked" };
  const dropped = { actorId: "cook", objectId: "lamp", damage: { changes: [fall] } };
  const step = { cause: "e0", step: "cracked" };
  const cracked = lamp((t) => ({ ...t, damage: step }));
  then("resident.dropped", dropped, cracked);
  const wet = { wetness: "soaked", heat: "warm", holds: "water", amount: 2 };
  then("elements.changed", { changes: [] }, reading("lamp", wet));
  const spent = lamp(({ burning: _, ...t }) => ({ ...t, resource: oil(0) }));
  then("amount.settled", { change: "use" }, spent);
  then("visitor.fastening", { outcome: "open" }, { fastenings: { latches: { lid: "open" } } });
  then("elements.changed", { changes: [] }, reading("box", { ...cold, heat: "burning" }));
  const burned = { kind: "burned", objectId: "box", setter: "persona:zed", ashGrams: 50 };
  const ash = reading("box", { ...cold, heat: "charred", ash: true });
  then("elements.changed", { changes: [burned] }, ash);
  const pieces = ["cup.piece-1"];
  const smash = { cause: "e6", objectId: "cups", how: "blow", from: "whole", to: "broken", pieces };
  const losses = [{ source: "cups", thing: { objectId: "cup" }, pieces }];
  then("visitor.use", { damage: encodeCanonicalNode({ changes: [smash], losses }) }, {});
  return (thing: string, starter: boolean, chosen?: string, firsthand = false) => {
    const [who, head] = [reader as never, state as never];
    const view = [true, undefined, firsthand, chosen] as const;
    const history = new DamageHistory(map as never, who, starter, head, ...view);
    for (const step of steps) history.visit(step as never, thing);
    return history.answer(thing);
  };
}

const kind = "change";
it("tells the starter all of it and a witness what they saw, in sentences", async () => {
  const ask = await played();
  const thing = "lamp";
  const drop = { kind, thing, how: "fall", from: "whole", to: "cracked", cause: "e0" };
  const by = { act: "drop", by: "cook", target: "lamp" };
  const wet = { kind, thing, cause: "e1", act: "exposure" };
  const all = ask("lamp", true);
  expect(all).toEqual({
    shows: "cracked",
    changes: [
      { ...drop, ...by },
      { ...wet, how: "wetness", from: "dry", to: "soaked" },
      { ...wet, how: "heat", from: "cold", to: "warm" },
      { ...wet, how: "contents", from: "none", to: "2 water" },
      { ...wet, how: "contents", cause: "e2", act: "use", from: "3 measures", to: "none" },
      { ...wet, how: "light", cause: "e2", act: "out of fuel", from: "lit", to: "out" },
    ],
  });
  // Warmth and a dry thing are felt, and nobody counts another's oil to the unit.
  expect(ask("lamp", false)).toEqual({
    shows: "cracked",
    changes: [
      { ...drop, ...by },
      { kind, thing, how: "wetness", to: "soaked" },
      { kind, thing, how: "contents", from: "none", to: "2 water" },
      { kind, thing, how: "contents", from: "a few measures", to: "none" },
      { kind, thing, how: "light", from: "lit", to: "out" },
    ],
  });
  expect(ask("box", true)).toMatchObject({
    shows: "ash",
    changes: [
      { how: "fastening", act: "unfasten", by: "zed", from: "fastened", to: "open" },
      { how: "caught", to: "burning" },
      { how: "burned", by: "zed", to: "ash", spilled: ["coin"], left: "50 g of ash" },
    ],
  });
  const page = { version: 1, entries: [], ...ask("lamp", false, undefined, true) } as const;
  const comic = await whyComic(page, true, undefined, {} as never);
  expect(comic).toHaveProperty("captions.1", "lamp was left soaked.");
  expect(comic).toHaveProperty("captions.4", "lamp went from lit to out.");
  // The coin is named "lamp", and the lamp's look handle is the issued one.
  expect(ask("visitor-object-1", true).changes).toEqual(all.changes);
  expect(ask("coin", true, "lamp").changes).toEqual(all.changes);
  expect(ask("visitor-object-3", true).changes).toEqual([]);
  // The unit that broke straight out of its group has that break in its own history.
  expect(ask("cup", true).changes).toMatchObject([{ thing: "cups", made: "cup", by: "zed" }]);
});
