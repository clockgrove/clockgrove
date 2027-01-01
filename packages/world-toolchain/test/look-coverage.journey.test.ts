// test-tier: 1
// test-seconds: 15
// test-claim: The installed pack visible command reports combined and partial art and validates backdrop lettering.
// test-reason: Uses the installed CLI and a source pack.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { elementSource } from "../../simulator/test/fixtures/elements-game.js";
import { writePack } from "../../simulator/test/fixtures/winnability.js";
import { installToolchain } from "./installed-runtime.js";

it("checks backdrop lettering and both lid states even though the chest starts open", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "look-coverage-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  await writePack(
    join(cwd, "pack"),
    await elementSource(
      [
        ["chest", "material", "iron"],
        ["hall", "weather", "rain"],
        ["hall", "ground", "mud"],
      ],
      {
        fastenings: [
          {
            id: "catch",
            kind: "latch",
            on: { entityId: "beacon.chest" },
            withstands: 60,
            fastened: false,
          },
        ],
      },
    ),
  );
  await writeFile(
    join(cwd, "look.json"),
    JSON.stringify({
      backdropLettering: { "place@weather=rain": ["Harbour Stores"] },
      facts: ["lid", "material", "weather", "ground"],
      families: { "beacon.chest": "boxes" },
      pieces: {
        "family:boxes@lid=closed@material=iron": "iron.svg",
        "place@weather=rain": "rain.svg",
        "family:boxes@lid=open": "open.svg",
        thing: "token.svg",
      },
    }),
  );
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const stdout = execFileSync(
    process.execPath,
    [cli, "pack", "visible", "--pack", "pack", "--look", "look.json"],
    { cwd, encoding: "utf8" },
  );
  for (const backdropLettering of [
    { "place@weather=rain": [" "] },
    { "place:missing": ["Shop"] },
    { thing: ["Shop"] },
  ]) {
    await writeFile(
      join(cwd, "look.json"),
      JSON.stringify({
        pieces: { "place@weather=rain": "rain.svg", thing: "token.svg" },
        backdropLettering,
      }),
    );
    expect(() =>
      execFileSync(
        process.execPath,
        [cli, "pack", "visible", "--pack", "pack", "--look", "look.json"],
        { cwd, stdio: "pipe" },
      ),
    ).toThrow();
  }
  const { coverage } = JSON.parse(stdout).result;
  expect(coverage.filter((row: { fact?: string }) => row.fact === "lid")).toEqual([
    {
      kind: "thing",
      id: "beacon.chest",
      fact: "lid",
      value: "open",
      fallback: false,
      piece: "family:boxes@lid=open",
    },
    {
      kind: "thing",
      id: "beacon.chest",
      fact: "lid",
      value: "closed",
      fallback: true,
      piece: "thing",
    },
  ]);
  const iron = { fact: "material", value: "iron" };
  const mud = { fact: "ground", value: "mud" };
  expect(coverage.filter((row: { readings?: unknown }) => row.readings)).toEqual([
    {
      kind: "thing",
      id: "beacon.chest",
      readings: [{ fact: "lid", value: "open" }, iron],
      piece: "family:boxes@lid=open",
      fallback: true,
      lettered: [iron],
    },
    {
      kind: "thing",
      id: "beacon.chest",
      readings: [{ fact: "lid", value: "closed" }, iron],
      piece: "family:boxes@lid=closed@material=iron",
      fallback: false,
      lettered: [],
    },
    {
      kind: "place",
      id: "beacon.hall",
      readings: [{ fact: "weather", value: "rain" }, mud],
      piece: "place@weather=rain",
      fallback: true,
      lettered: [mud],
    },
  ]);
});
