// test-tier: 1 (30s)
// test-reason: Installs the standalone toolchain and starts living games
// test-seconds: 23
// test-claim: An installed typed script plays the guide, sees refusals, scores and witnessed choices, speaks to residents, waits, rewinds, plays opening, own-time and passive packs, and replays its steps.
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    entities: p.entities.map((item) =>
      item.id === "beacon.desk" ? { ...item, irreversibleUses: ["strike"] } : item,
    ),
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
  const behavior = "policies/behavior.json";
  const mind = decodeResource(hall.resources[behavior]!, behavior) as Json;
  const says = (line: string, ...claims: string[]) => ({ says: line, claims });
  mind.policy.stances = {
    schemaVersion: 1,
    subjects: [
      {
        id: "song",
        asked: ["the song"],
        facts: [
          {
            id: "song",
            claims: [
              { id: "old", says: "It is old.", heard: ["old"], true: true },
              { id: "new", says: "It is new.", heard: ["new"] },
            ],
          },
        ],
      },
    ],
    characters: [
      {
        actorId: "beacon.master",
        believes: ["old"],
        subjects: [
          {
            subject: "song",
            stance: "tell",
            tell: says("It is an old one.", "old"),
            closed: says("Not now."),
          },
        ],
      },
    ],
  };
  hall.resources[behavior] = encodeResource(mind);
  hall.manifest.policies.find((p: Json) => p.path === behavior).sha256 = await sha256Hex(
    hall.resources[behavior],
  );
  await writePack(join(cwd, "hall"), hall);
  const worlds = join(import.meta.dirname, "../../../examples/world-packs");
  await cp(join(worlds, "bellwater"), join(cwd, "bellwater"), { recursive: true });
  await writePack(
    join(cwd, "shared"),
    await editVisitorPolicy(await lighthouseGameSource("tower"), (p) => ({
      ...p,
      maximumPlayers: 2,
      games: p.games?.map((game) => ({
        ...game,
        players: { ...game.players, min: 2, max: 2 },
        start: { on: "players" as const },
      })),
    })),
  );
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
              point.id === "charts" ? { ...point, says: "Charts found.", undo: "kept" } : point,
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
import { execFileSync } from "node:child_process";
import { play } from "clockgrove/play";
const game = await play("./hall");
const first = game.current;
assert.equal((await game.act("xyzzy")).refusal.code, "not-understood");
assert.deepEqual((await game.act("go east")).refusal, {
  code: "entry-denied",
  reason: "Only lighthouse staff may enter the oil store.",
});
assert.equal(game.current, first);
assert.equal((await game.undo()).refusal.code, "nothing-to-undo");
const greeting = await game.act("say Hello there");
assert.ok(greeting.messages.includes("Hello there"));
assert.equal(await game.undo(), first);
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
  assert.equal(await game.undo(), first);
}
const hammer = first.acts.find(a => a.kind === "pickup" && a.terms.objectId === "beacon.hammer");
assert.ok(hammer);
const holding = await game.act(hammer);
const strike = holding.acts.find(a => a.kind === "use" && a.terms.targetId === "beacon.desk" && a.terms.toolId === "beacon.hammer");
assert.ok(strike);
const struck = await game.act(strike);
assert.equal(struck.refusal, undefined);
assert.ok(struck.time > holding.time);
assert.equal(await game.undo(), holding);
await assert.rejects(play("./shared"), /needs 2 players/);
const cave = await play("./bellwater");
await cave.act({ kind: "move", exit: "mouth" });
const mouth = cave.current;
const wait = mouth.acts.find(a => a.kind === "wait" && a.asks);
assert.deepEqual(wait.asks, { minutes: "amount" });
assert.equal((await cave.act(wait)).refusal.code, "needs-terms");
for (const input of ["wait 5 minutes", "wait 5", { ...wait, terms: { ...wait.terms, minutes: 5 } }, { kind: "wait", minutes: 5 }]) {
  assert.equal((await cave.act(input)).time, mouth.time + 300000n);
  assert.deepEqual(cave.steps.at(-1), { player: 1, kind: "offer", act: { kind: "wait", minutes: 5 } });
  await cave.undo();
}
const absent = { code: "unavailable", reason: "That object is unavailable here." };
for (const input of ["take lantern", "pick up the lantern", { kind: "pickup", objectId: "bellwater.lantern" }])
  assert.deepEqual((await cave.act(input)).refusal, absent);
assert.equal((await cave.act("whisper hermit hello")).refusal.code, "absent");
assert.equal((await cave.act({ kind: "nonsense" })).refusal.code, "not-understood");
assert.equal(cave.steps.length, 1);
game.startOver();
const copied = JSON.parse(JSON.stringify(first.acts.find(a => a.terms.objectId === "beacon.hammer" && a.kind === "pickup")));
const name = copied.says.replace("pick up ", "");
for (const input of [copied, "take the " + name, "pick up " + name, { kind: "pickup", objectId: "beacon.hammer" }]) {
  assert.equal((await game.act(input)).refusal, undefined);
  assert.deepEqual(game.steps, [{ player: 1, kind: "pickup", objectId: "beacon.hammer" }]);
  assert.equal((await game.act("examine the " + name)).refusal, undefined);
  game.startOver();
  assert.deepEqual(game.steps, []);
}
assert.ok((await game.act("ask the keeper What is the song?")).messages.includes("It is an old one."));
assert.equal((await game.act("whisper keeper Hello")).refusal, undefined);
game.startOver();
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
  assert.deepEqual(climb.steps, [{ player: 1, kind: "move", exit: "north" }, { player: 1, kind: "move", exit: "up" }]);
  if (mode === "passive") {
    const args = ["pack", "walkthrough", "--pack", "./lighthouse", "--game", "climb", "--steps", JSON.stringify(climb.steps)];
    const replay = JSON.parse(execFileSync("node_modules/.bin/clockgrove", args, { encoding: "utf8" }));
    assert.equal(replay.result.ending, "tower");
  }
  assert.equal((await climb.undo()).score, 1);
  assert.equal(climb.steps.length, 1);
  const back = await climb.undo();
  assert.equal(back.score, 1);
  assert.deepEqual(back.points, gallery.points);
  assert.equal((await climb.act("go north")).points.length, 0);
  assert.equal(climb.startOver().score, 0);
  assert.equal(climb.startOver().time, mode === "opening" ? 106000n : 100000n);
}
 `,
  );
  execFileSync(process.execPath, ["variants.mjs"], { cwd });
});
