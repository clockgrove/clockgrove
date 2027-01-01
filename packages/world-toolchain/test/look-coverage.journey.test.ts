// test-tier: 1
// test-seconds: 15
// test-claim: The installed pack visible command reports combined and partial art and validates backdrop lettering.
// test-reason: Uses the installed CLI and a source pack.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  expect(
    execFileSync(process.execPath, [cli, "world", "dev", "--help"], { cwd, encoding: "utf8" }),
  ).toContain("Usage: clockgrove world dev");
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
  const face = await readFile(
    new URL("../../../apps/media-factory/src/picture/fonts/Literata.ttf", import.meta.url),
  );
  await writeFile(join(cwd, "face.ttf"), face);
  await writeFile(join(cwd, "broken.ttf"), face.subarray(0, face.length / 2));
  for (const font of ["face.ttf", "missing.ttf", "broken.ttf", "pack"]) {
    await writeFile(
      join(cwd, "look.json"),
      JSON.stringify({ pieces: { thing: "token.svg" }, font }),
    );
    const result = spawnSync(
      process.execPath,
      [cli, "pack", "visible", "--pack", "pack", "--look", "look.json"],
      { cwd, encoding: "utf8" },
    );
    if (font === "face.ttf") expect(result.status).toBe(0);
    else {
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain("look.json font");
      expect(result.stdout + result.stderr).toContain(font);
    }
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
