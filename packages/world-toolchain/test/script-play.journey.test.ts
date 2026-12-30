// test-tier: 1 (30s)
// test-reason: Installs the standalone toolchain and starts living games
// test-seconds: 23
// test-claim: An installed typed script plays the guide, sees refusals, scores and witnessed choices, rewinds and plays opening, own-time and passive packs.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it, onTestFinished } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import {
  lighthouseGameSource,
  privateLighthouseSource,
} from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { installToolchain } from "./installed-runtime.js";

it("plays the guide and living variants from the installed module", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "script-play-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const tower = await lighthouseGameSource("tower");
  await writePack(join(cwd, "lighthouse"), tower);
  const guide = await readFile(join(import.meta.dirname, "../docs/script-play.md"), "utf8");
  await writeFile(join(cwd, "climb.mts"), guide.split("```ts\n")[1]!.split("```")[0]!);
  execFileSync(
    resolve(import.meta.dirname, "../../../node_modules/.bin/tsc"),
    ["--strict", "--module", "nodenext", "--target", "esnext", "--noEmit", "climb.mts"],
    { cwd, stdio: "inherit" },
  );
  execFileSync(process.execPath, ["climb.mts"], { cwd });
  const hall = await editVisitorPolicy(await privateLighthouseSource(true), (p) => ({
    ...p,
    livingOnly: true,
    sharedGuests: true,
    maximumPlayers: 1,
    games: decodeGames(),
    residentDecisions: [
      {
        id: "corner",
        actorId: "beacon.master",
        spaceId: "beacon.hall",
        when: { kind: "act", label: "Corner the keeper" },
        choices: [
          { id: "hide", label: "Stay quiet", effect: { kind: "quiet" } },
          { id: "warn", label: "Warn them", effect: { kind: "say", line: "Watch out!" } },
        ],
        fallback: "hide",
      },
    ],
  }));
  function decodeGames() {
    const path = "policies/visitors.json";
    return (decodeResource(tower.resources[path]!, path) as Json).games;
  }
  await writePack(join(cwd, "hall"), hall);
  for (const mode of ["opening", "own", "passive"]) {
    const source = await lighthouseGameSource("tower");
    const { manifest, resources } = source;
    if (mode === "opening") manifest.openingRun = { durationMs: 6000n };
    if (mode === "own") {
      const path = "policies/clock.json";
      resources[path] = encodeResource({
        ...(decodeResource(resources[path]!, path) as object),
        time: "own",
      });
      manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
        resources[path],
      );
    }
    if (mode === "passive") {
      const path = "policies/behavior.json";
      manifest.policies = manifest.policies.filter((p: Json) => p.path !== path);
      delete resources[path];
      for (const seed of manifest.cognitiveSeeds) delete resources[seed.path];
      manifest.cognitiveSeeds = [];
      const keeper = "archetypes/keeper.json";
      resources[keeper] = encodeResource({
        ...(decodeResource(resources[keeper]!, keeper) as object),
        traits: [],
      });
      manifest.archetypes.find((a: Json) => a.path === keeper).sha256 = await sha256Hex(
        resources[keeper],
      );
    }
    await writePack(
      join(cwd, mode),
      await editVisitorPolicy(source, (p) => ({
        ...p,
        games: p.games?.map((game) => ({
          ...game,
          score: {
            ...game.score,
            points: game.score!.points.map((point) =>
              point.id === "charts" ? { ...point, says: "Charts found." } : point,
            ),
          },
        })),
      })),
    );
  }
  await writeFile(
    join(cwd, "variants.mjs"),
    `
import assert from "node:assert/strict";
import { play } from "clockgrove/play";
const game = await play("./hall");
const first = game.current;
assert.equal((await game.act("xyzzy")).refusal.code, "not-understood");
assert.deepEqual((await game.act("go east")).refusal, {
  code: "entry-denied",
  reason: "Only lighthouse staff may enter the oil store.",
});
assert.equal(game.current, first);
assert.equal(game.undo().refusal.code, "nothing-to-undo");
const greeting = await game.act("say Hello there");
assert.ok(greeting.messages.includes("Hello there"));
assert.equal(game.undo(), first);
for (const corner of ["warn", "Warn them", undefined, "unknown"]) {
  const picked = corner === "warn" || corner === "Warn them";
  const step = await game.act("Corner the keeper", corner ? { corner } : undefined);
  assert.deepEqual(step.decisions, [
    {
      point: "corner",
      resident: "beacon.master",
      choice: picked ? "warn" : "hide",
      source: picked ? "script" : "fallback",
    },
  ]);
  assert.equal(step.messages.includes("Watch out!"), picked);
  assert.equal(game.undo(), first);
}
for (const mode of ["opening", "own", "passive"]) {
  const climb = await play("./" + mode);
  assert.equal(climb.current.time, mode === "opening" ? 106000n : 100000n);
  const gallery = await climb.act("go north");
  assert.equal(gallery.time, mode === "opening" ? 166000n : 160000n);
  assert.deepEqual(gallery.points, [{ id: "charts", worth: 1, says: "Charts found." }]);
  assert.ok(gallery.messages.includes("Charts found."));
  const win = await climb.act("go up");
  assert.equal(win.score, 2);
  assert.equal(win.ending.id, "tower");
  assert.equal(win.ending.how, "Visit the gallery and lantern room.");
  assert.equal(climb.undo().score, 1);
  assert.equal(climb.startOver().time, mode === "opening" ? 106000n : 100000n);
}
 `,
  );
  execFileSync(process.execPath, ["variants.mjs"], { cwd });
});
