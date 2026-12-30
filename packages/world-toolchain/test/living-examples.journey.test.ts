// test-tier: 1
// test-seconds: 29
// test-claim: The published living games replay to their declared wins, keep them as saved wins that name what changed, and distinguish witnesses from trap coverage.
// test-reason: Runs the installed CLI against the source folders and steps in the author guide.
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { installToolchain } from "./installed-runtime.js";

it("checks and wins every game in the living examples guide", async ({ onTestFinished }) => {
  const cwd = await mkdtemp(join(tmpdir(), "living-examples-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const guide = await readFile(join(import.meta.dirname, "../docs/distribution.md"), "utf8");
  const root = join(import.meta.dirname, "../../..");
  for (const [name, ending, count, party] of [
    ["Lighthouse gallery", "gallery", 1, 0],
    ["Lighthouse tower", "tower", 2, 0],
    ["Lighthouse hammer", "hammer", 3, 0],
    ["Orchard", "tour", 8, 0],
    ["Humming cave", "home", 10, 13],
    ["Expedition", "home", 13, 17],
    ["Bellwater", "home", 24, 27],
  ] as const) {
    const row = guide.split("\n").find((line) => line.startsWith(`| ${name} |`))!;
    const [, folder, , game, , options] = row.split("`");
    const pack = join(cwd, game!, ending);
    await cp(join(root, folder!), pack, { recursive: true });
    const run = (command: string, ...args: string[]) => call(command, "--game", game!, ...args);
    function call(command: string, ...args: string[]) {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [cli, "pack", command, "--pack", pack, ...args],
        { cwd, encoding: "utf8" },
      );
      expect(stderr, name).toBe("");
      const reply = JSON.parse(stdout);
      expect(status, name).toBe(reply.exitCode);
      return reply;
    }
    const check = run("winnability", ...options!.split(" "));
    if (party) {
      expect(check, name).toMatchObject({
        status: "failed",
        exitCode: 1,
        refusal: { code: "INCOMPLETE" },
        result: {
          complete: false,
          stopped: "max-positions",
          positions: 32,
          routes: { complete: false },
        },
      });
      expect(check.result).not.toHaveProperty("traps");
    } else {
      expect(check, name).toMatchObject({
        status: "ok",
        result: { search: "win", ending, reached: [ending], routes: { complete: false } },
      });
    }
    for (const size of party ? [count, party] : [count]) {
      const walk = size === party ? "walkthrough-two.json" : "walkthrough.json";
      const steps = await readFile(join(pack, walk), "utf8");
      if (size === party) {
        const [joinStep, ...acts] = JSON.parse(steps);
        expect(joinStep).toEqual({ player: 2, kind: "join" });
        expect(acts).toContainEqual(expect.objectContaining({ player: 2 }));
      } else if (!party) expect(check.result.walkthrough).toEqual(JSON.parse(steps));
      const won = { status: "ok", exitCode: 0, result: { ending, steps: size } };
      const save = () => run("walkthrough", "--steps", steps, "--save", `win-${size}`);
      expect(save(), name).toMatchObject(won);
      expect(save()).toMatchObject({ refusal: { code: "WIN_EXISTS" } });
      expect(call("walkthrough", "--win", `win-${size}`), name).toMatchObject(won);
      const file = join(pack, `wins/win-${size}.json`);
      const win = JSON.parse(await readFile(file, "utf8"));
      const { followed } = win.steps.at(-1);
      expect(followed.ending).toBe(ending);
      followed.place = "elsewhere";
      await writeFile(file, JSON.stringify(win));
      expect(call("walkthrough", "--win", `win-${size}`), name).toMatchObject({
        refusal: { code: "WIN_CHANGED", message: expect.stringContaining(`Step ${size} (`) },
        result: { step: size, field: "place", expected: "elsewhere", actual: expect.any(String) },
      });
    }
  }
});
