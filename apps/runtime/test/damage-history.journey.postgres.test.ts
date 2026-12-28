// test-tier: 1
// test-seconds: 43
// test-claim: Living damage follows broken supports and pieces, with personal gaps and claim and starter reads across undo and recovery.
// test-reason: Play, journal visibility and restarting the worker need the same PostgreSQL database.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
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
        entities: entities.map((item) => (item.id === toolId ? { ...item, light: true } : item)),
        livingOnly: true,
        game: {
          fire: true,
          visitors: { maximum: 4 },
          structure: [
            { id: chair, part: "post", bears: 30000 },
            { id: desk, part: "panel", restsOn: [chair], bears: 20000 },
            { id: chest, part: "panel", restsOn: [desk], bears: 0 },
          ],
        },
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
        { by: actor.personaId, thing: chair, tool: toolId, from: "whole", to: "cracked" },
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
        ...fallen.changes,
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
      expect(personal.changes.filter((c: { thing: string }) => c.thing === chair)).toEqual(
        (await history(friend.token, board)).changes,
      );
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
