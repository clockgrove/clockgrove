import { join } from "node:path";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  type MadeSource,
  type MadeWorldRecord,
  madeFiles,
  makeWorld,
  replayMadeWorld,
} from "../../cli/make-world.js";
import { readableSdkSource, readPackDirectory } from "../../cli/pack-source.js";
import { packPorts, ports } from "../../cli/ports.js";
import { createPrivateGameWorld, type GameAction, seedGenesis } from "../../src/index.js";
import { sha256Hex } from "../fixtures/lamp-hall.js";

const TOWER = join(import.meta.dirname, "../fixtures/tower");
const issuer = { issue: () => ({ gameId: "tower-game", guestId: "tower-guest" }) };

/** Plays the made world's recorded walkthrough from entry, as a guest would, and returns the last answer. */
async function play(source: MadeSource, walkthrough: readonly unknown[]) {
  const validated = await validateWorldPack(source, packPorts);
  const built = await buildWorldPack(source, packPorts);
  if (!validated.ok || !built.ok) throw new Error("a made world must build");
  const seeded = await seedGenesis(
    { artifact: built.value.artifact, source: built.value.source },
    ports,
  );
  if (!seeded.ok) throw new Error("a made world must seed");
  const path = "policies/tower.maker.visitors.json";
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: {
        ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
        spaceDefinitions: validated.value.spaces,
      },
    },
    issuer,
  );
  const game = world.start(issuer);
  let answer: unknown = game.read();
  for (const action of walkthrough) answer = game.act(action as GameAction);
  return answer as { outcome?: string };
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
    const made = await makeWorld(pack, seed);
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
    expect((await play(source, record.walkthrough)).outcome).toBe("won");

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
      const again = await makeWorld(pack, seed);
      if (!again.ok) throw new Error("the same seed must make the same world");
      expect(bytesOf(again.source, again.record)).toEqual(bytesOf(source, record));
      const recorded = decodeResource(encodeResource(record), "made-world.json") as MadeWorldRecord;
      const replayed = await replayMadeWorld(pack, recorded);
      if (!replayed.ok) throw new Error(JSON.stringify(replayed.refusal));
      expect(madeFiles(replayed.source)).toEqual(madeFiles(source));
    }
  }
  expect(offered).toBeGreaterThanOrEqual(90);
  expect(skipped).toBeGreaterThan(0);
  expect(fetch).not.toHaveBeenCalled();

  // A replay of a record whose generator version the pack no longer has is refused.
  const first = await makeWorld(pack, 9);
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
