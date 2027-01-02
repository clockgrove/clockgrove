// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 9
// test-claim: All 100 seeded tower requests retain their winning inputs and play through living commands with authored checks and deterministic replay.
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  type MadeSource,
  type MadeWorldRecord,
  madeFiles,
  makeWorld,
  replayMadeWorld,
} from "../../simulator/cli/make-world.js";
import { readableSdkSource, readPackDirectory } from "../../simulator/cli/pack-source.js";
import { packPorts, ports } from "../../simulator/cli/ports.js";
import { seedGenesis } from "../../simulator/src/genesis.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  lintWorldPack,
  parseVisitorPolicy,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import { checkMadeGame } from "../src/living-checks.js";
import { seededPlayWorld } from "../src/play-world.js";

const TOWER = join(import.meta.dirname, "../../simulator/test/fixtures/tower");
// Before the switch, each successful seed took this many "up" moves.
// A dot skipped that seed. Request 99 reached seed 100.
const climbs =
  "..432244.22222243..322...2..23..4...4.2..2.42...2322...32324.3...3...2..2.4.3.42.4.2...2.2.323.424..2";

async function play(source: MadeSource, walkthrough: readonly { exit: string }[]) {
  const validated = await validateWorldPack(source, packPorts);
  const built = await buildWorldPack(source, packPorts);
  if (!validated.ok || !built.ok) throw new Error("a made world must build");
  const seeded = await seedGenesis(
    { artifact: built.value.artifact, source: built.value.source },
    ports,
  );
  if (!seeded.ok) throw new Error("a made world must seed");
  const world = seededPlayWorld(source, seeded.value);
  if (!world.ok) throw new Error(world.error.message);
  expect(world.policy).toMatchObject({ livingOnly: true, sharedGuests: true, maximumPlayers: 1 });
  expect(world.policy).not.toHaveProperty("game");
  expect(world.policy.games).toMatchObject([{ id: "journey" }]);
  let step = await world.act(world.initial, 1, "visitor.join", {});
  for (const move of walkthrough) {
    if (!step.position) throw new Error("guest could not advance");
    expect(step.position.document.state.games?.ended ?? []).toEqual([]);
    step = await world.act(step.position, 1, "visitor.move", { exit: move.exit });
  }
  expect(step.position?.document.state.games?.ended).toMatchObject([
    { game: "journey", ending: "arrival", players: [{ result: "win" }] },
  ]);
}

const bytesOf = (source: MadeSource, record: MadeWorldRecord) =>
  encodeResource({ files: madeFiles(source), record });

it("makes 100 small towers from seeds without a model, and every one offered is won", async () => {
  const fetch = vi.fn(() =>
    Promise.reject(new Error("no model is reachable while a world is made")),
  );
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => void vi.unstubAllGlobals());
  const pack = readableSdkSource(await readPackDirectory(TOWER));
  const parts = new Set(
    (
      decodeResource(pack.resources["policies/generator.json"]!, "generator") as {
        rooms: { name: string }[];
        items: { name: string }[];
      }
    ).rooms
      .map(({ name }) => name)
      .concat(["Candle", "Rope", "Chest"]),
  );

  let offered = 0;
  let skipped = 0;
  for (let seed = 0; seed < 100; seed += 1) {
    const made = await makeWorld(pack, seed, checkMadeGame);
    if (!made.ok) {
      // Never offered: every stated attempt was checked and skipped.
      expect(made.refusal.code).toBe("NO_SOUND_WORLD");
      expect(made.skipped.map((entry) => entry.seed)).toEqual(
        Array.from({ length: 12 }, (_, index) => seed + index),
      );
      continue;
    }
    offered += 1;
    const { record, source } = made;
    // The record starts from the seed and the generator's version; the skipped seeds precede it.
    expect(record.generator).toEqual({ id: "tower.maker", version: "1.0.0" });
    expect(record.asked).toBe(seed);
    expect(record.skipped.map((entry) => entry.seed)).toEqual(
      Array.from({ length: record.seed - seed }, (_, index) => seed + index),
    );
    skipped += record.skipped.length;
    let accepted = seed;
    while (climbs[accepted] === ".") accepted++;
    expect(record.seed).toBe(accepted);
    const moves = Array.from({ length: Number(climbs[accepted]) }, () => ({
      kind: "move",
      exit: "up",
    }));
    expect(record.walkthrough).toEqual(moves);
    await play(source, moves);

    // Every place and thing says why it is there, and its words were written in the pack.
    const policy = parseVisitorPolicy(
      decodeResource(source.resources["policies/tower.maker.visitors.json"]!, "visitors"),
    );
    const subjects = [...policy.spaces, ...policy.entities];
    expect(record.placed.map((entry) => entry.subject).sort()).toEqual(
      subjects.map(({ id }) => id).sort(),
    );
    for (const { name } of subjects) expect(parts.has(name)).toBe(true);

    if (seed < 10) {
      // The same pack, generator and seed make the same world, byte for byte; the record alone replays it.
      const again = await makeWorld(pack, seed, checkMadeGame);
      if (!again.ok) throw new Error("the same seed must make the same world");
      expect(bytesOf(again.source, again.record)).toEqual(bytesOf(source, record));
      const recorded = decodeResource(encodeResource(record), "made-world.json") as MadeWorldRecord;
      const replayed = await replayMadeWorld(pack, recorded);
      if (!replayed.ok) throw new Error(JSON.stringify(replayed.refusal));
      expect(madeFiles(replayed.source)).toEqual(madeFiles(source));
    }
  }
  expect(offered).toBe(100);
  expect(skipped).toBeGreaterThan(0);
  expect(fetch).not.toHaveBeenCalled();

  // A replay of a record whose generator version the pack no longer has is refused.
  const first = await makeWorld(pack, 9, checkMadeGame);
  if (!first.ok) throw new Error("seed 9 makes a tower");
  const stale = { ...first.record, generator: { id: "tower.maker", version: "0.9.0" } };
  expect(await replayMadeWorld(pack, stale)).toMatchObject({
    ok: false,
    refusal: { code: "REPLAY_MISMATCH", path: "record.generator" },
  });

  // A part missing a fact is never sent to a model: each seed is skipped and nothing is offered.
  const generator = decodeResource(pack.resources["policies/generator.json"]!, "generator") as {
    rooms: { facts: Record<string, unknown> }[];
  };
  delete generator.rooms[0]!.facts.footing;
  const bytes = encodeResource(generator);
  const manifest = structuredClone(pack.manifest) as {
    policies: { path: string; sha256: string }[];
  };
  manifest.policies.find((entry) => entry.path === "policies/generator.json")!.sha256 =
    await sha256Hex(bytes);
  const unfinished = await makeWorld(
    { ...pack, manifest, resources: { ...pack.resources, "policies/generator.json": bytes } },
    0,
    checkMadeGame,
  );
  expect(unfinished).toMatchObject({ ok: false, refusal: { code: "NO_SOUND_WORLD" } });
  if (unfinished.ok) return;
  expect(unfinished.skipped).toHaveLength(12);
  for (const entry of unfinished.skipped)
    expect(entry.refusal).toEqual({
      code: "MISSING_FACTS",
      path: "facts.tower.maker.place-1",
      message: "tower.maker.place-1 has no footing",
    });
  expect(fetch).not.toHaveBeenCalled();
}, 120_000);

it("keeps unmarked maker 2 names bare and copies only authored item readings", async () => {
  const pack = readableSdkSource(await readPackDirectory(TOWER));
  const tower = await validateWorldPack(pack, packPorts);
  if (!tower.ok) throw new Error("tower must validate");
  expect(lintWorldPack(tower.value)).toEqual([]);
  const path = "policies/generator.json";
  const generator = decodeResource(pack.resources[path]!, "generator") as {
    items: Record<string, unknown>[];
    things: { min: number; max: number };
  };
  generator.things = { min: 1, max: 1 };
  const part = { ...generator.items[0] };
  delete part.article;
  for (const reading of [
    { name: "Excalibur" },
    { name: "Marta's key", proper: true },
    { name: "pebbles", article: "some" },
  ]) {
    generator.items = [{ ...part, ...reading }];
    const bytes = encodeResource(generator);
    const input = { ...pack, resources: { ...pack.resources, [path]: bytes } };
    const made = await makeWorld(input, 9, checkMadeGame);
    if (!made.ok) throw new Error(made.refusal.message);
    expect(made.record.maker).toBe(2);
    const policy = decodeResource(
      made.source.resources["policies/tower.maker.visitors.json"]!,
      "visitors",
    ) as {
      entities: { id: string; description: string }[];
    };
    expect(policy.entities.length).toBeGreaterThan(0);
    for (const { id, description, ...words } of policy.entities) expect(words).toEqual(reading);
    expect((await replayMadeWorld(input, made.record)).ok).toBe(true);
    const validated = await validateWorldPack(input, packPorts);
    if (!validated.ok) throw new Error("generator must validate");
    expect(lintWorldPack(validated.value).map(({ code, path }) => ({ code, path }))).toEqual(
      reading.name === "Excalibur"
        ? [{ code: "MISSING_ARTICLE", path: "policies/generator.json#items" }]
        : [],
    );
  }
});
