// test-tier: 1
// test-reason: Builds, seeds and plays text packs through the living CLI.
// test-seconds: 3
// test-claim: Text worlds play on their chosen clocks and check every game when present.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { livingCommands } from "../src/living-checks.js";

it("plays a trading village and a noir city and checks each mystery from the opening", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "text-starts-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const command = livingCommands(new Map(), async () => {
    throw Error("No recorded walkthrough");
  }).get("pack from-text")!;
  async function compile(name: string, draft: object) {
    const file = join(cwd, name + ".json");
    await writeFile(file, JSON.stringify(draft));
    return command.run({ "--brief": file, "--out": join(cwd, name), "--search": "win" });
  }
  async function clock(name: string) {
    return JSON.parse(await readFile(join(cwd, name, "resources/policies/clock.json"), "utf8"))
      .time;
  }
  const turn = (spaceId: string) => ({
    status: "ok",
    result: { players: [{ player: 1, spaceId }], walkthrough: [{ player: 1, kind: "listen" }] },
  });
  const presentation = { voice: "Plain words.", media: ["text"] };
  const room = (id: string, description: string, paths: string[] = []) => ({
    id,
    name: id.split(".")[1],
    description,
    exits: paths.map((to) => ({ name: to.split(".")[1], to, lit: true })),
  });
  const policy = { type: "clockgrove.visitor-policy", schemaVersion: 1 };
  const village = {
    id: "mill.village",
    presentation,
    time: "either",
    placements: { "mill.grain": "mill.square" },
    economy: {
      trading: { schemaVersion: 1 },
      kinds: [
        {
          kind: "grain",
          one: "sack",
          many: "sacks",
          mass: 500,
          splits: true,
          archetypeId: "mill.grain-kind@1",
        },
      ],
      amounts: { "mill.grain": { kind: "grain", quantity: 3 } },
    },
    policy: {
      ...policy,
      maximumPlayers: 2,
      entrySpaceId: "mill.square",
      games: [],
      spaces: [room("mill.square", "Farmers barter by the wheel.")],
      entities: [{ id: "mill.grain", name: "Grain", description: "Sacks ready for trade." }],
    },
  };
  expect(await compile("village", village)).toMatchObject(turn("mill.square"));
  expect(await clock("village")).toBe("either");
  const city = {
    id: "night.city",
    time: "own",
    presentation: { voice: "Clipped noir.", media: ["text"] },
    placements: { "night.cab": "night.arcade" },
    policy: {
      ...policy,
      entrySpaceId: "night.arcade",
      spaces: [
        room("night.arcade", "Neon drips off the awning.", ["night.alley"]),
        room("night.alley", "A dead end."),
      ],
      entities: [{ id: "night.cab", name: "Taxi", description: "Its meter ticks." }],
    },
  };
  expect(await compile("city", city)).toMatchObject(turn("night.arcade"));
  expect(await clock("city")).toBe("own");
  const mystery = (id: string, space: string) => ({
    id,
    name: id,
    about: "Find the missing letter.",
    space: "ink.hall",
    players: { min: 1, max: 1 },
    start: { on: "players" },
    endings: [
      {
        id: "found",
        name: "Found",
        how: "Follow the ink.",
        says: "A confession!",
        result: "win",
        when: { is: "player-in", space: "ink." + space },
      },
    ],
  });
  const first = mystery("theft", "study");
  const house = (games: (typeof first)[]) => ({
    id: "ink.mystery",
    presentation,
    time: "play",
    placements: { "ink.pen": "ink.hall" },
    policy: {
      ...policy,
      entrySpaceId: "ink.hall",
      games,
      spaces: [
        room("ink.hall", "An ink trail.", ["ink.study", "ink.attic"]),
        room("ink.study", "A drawer."),
        room("ink.attic", "A trunk."),
      ],
      entities: [{ id: "ink.pen", name: "Pen", description: "Leaking ink." }],
    },
  });
  const route = (exit: string) => ({ walkthrough: [{ player: 1, kind: "move", exit }] });
  expect(await compile("solo", house([first]))).toMatchObject({
    status: "ok",
    result: route("study"),
  });
  expect(await clock("solo")).toBe("play");
  expect(await compile("pair", house([first, mystery("forgery", "attic")]))).toMatchObject({
    status: "ok",
    result: {
      games: [
        { game: "theft", report: route("study") },
        { game: "forgery", report: route("attic") },
      ],
    },
  });
  const lost = mystery("lost", "attic");
  const broken = house([first, lost]);
  broken.policy.spaces[0]!.exits.pop();
  expect(await compile("broken", broken)).toMatchObject({
    status: "failed",
    refusal: { code: "TRAP" },
    result: { game: "lost" },
  });
  expect(existsSync(join(cwd, "broken"))).toBe(false);
});
