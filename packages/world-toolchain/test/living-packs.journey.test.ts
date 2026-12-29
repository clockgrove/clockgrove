// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 16
// test-claim: Shortest retrieval wins replay from genesis in all three living packs and retain earned points at cutoff.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { hummingCaveSource, writeHummingCave } from "../../simulator/test/fixtures/humming-cave.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { installToolchain } from "./installed-runtime.js";

it("proves and replays the shortest living retrievals within the CLI heap", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-retrieval-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const cave = join(cwd, "cave");
  await writeHummingCave(cave);
  const expedition = join(import.meta.dirname, "../../simulator/test/fixtures/expedition");
  const bellwater = join(import.meta.dirname, "../../../examples/world-packs/bellwater");
  // Each round trip crosses every intervening way twice. Add distinct acts:
  // cave takes two things, lights, extinguishes, feels and shelves;
  // expedition takes two and lights; Bellwater takes four, lights, opens and hangs two.
  for (const [pack, game, count, elapsedMs] of [
    [cave, "humming", 10, "290000"],
    [expedition, "retrieval", 13, "780000"],
    [bellwater, "bellwater", 24, "1090000"],
  ] as const) {
    function run(command: string, ...args: string[]) {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        ["--max-old-space-size=96", cli, "pack", command, "--pack", pack, "--game", game, ...args],
        { cwd, encoding: "utf8" },
      );
      expect(stderr).toBe("");
      const reply = JSON.parse(stdout);
      expect(status).toBe(reply.exitCode);
      return reply;
    }
    const search = (...args: string[]) => run("winnability", "--search", "shortest", ...args);
    const checked = search();
    expect(checked).toMatchObject({
      status: "ok",
      result: {
        complete: true,
        forcedWin: true,
        shortest: count,
        positions: count + 1,
        elapsedMs,
        reached: ["home"],
        routes: { complete: false },
      },
    });
    expect(checked.result).not.toHaveProperty("traps");
    const route = checked.result.walkthrough;
    expect(route).toHaveLength(count);
    expect(run("walkthrough", "--steps", JSON.stringify(route))).toMatchObject({
      status: "ok",
      result: { ending: "home", steps: count, elapsedMs },
    });
    if (pack === cave) {
      // Marking the way down removes the need to take, light and extinguish the lamp.
      await writePack(
        cave,
        await editVisitorPolicy(await hummingCaveSource(), (policy) => ({
          ...policy,
          spaces: policy.spaces.map((room) => ({
            ...room,
            exits: room.exits.map((exit) => ({ ...exit, lit: true })),
          })),
        })),
      );
      const marked = search();
      expect(marked).toMatchObject({
        status: "ok",
        result: { shortest: 7, lowerBound: { lighting: 0 } },
      });
      expect(
        run("walkthrough", "--steps", JSON.stringify(marked.result.walkthrough)),
      ).toMatchObject({
        status: "ok",
        result: { ending: "home", steps: 7, elapsedMs: "260000" },
      });

      // Restore the unmarked exit. A sealed fire lights the mouth without a lantern.
      const fire = await hummingCaveSource();
      const path = "actors/torch.json";
      const subject = "cave.torch";
      const lantern = "actors/lantern.json";
      const torch = decodeResource(fire.resources[lantern]!, lantern) as Json;
      torch.placement.space.id = "cave.mouth";
      fire.resources[path] = encodeResource({ ...torch, id: subject });
      fire.manifest.actors.push({
        id: subject,
        path,
        version: 1,
        sha256: await sha256Hex(fire.resources[path]),
      });
      fire.manifest.facts = [
        { subject, fact: "heat", status: "sealed", value: "burning" },
        { subject, fact: "material", status: "confirmed", value: "linen" },
      ];
      fire.manifest.elementClasses = [{ material: "linen", status: "confirmed", class: "cloth" }];
      await writePack(
        cave,
        await editVisitorPolicy(fire, (policy) => ({
          ...policy,
          game: { fire: true },
          entities: [
            ...policy.entities,
            { id: subject, name: "torch", description: "A burning torch." },
          ],
        })),
      );
      expect(
        run("walkthrough", "--steps", JSON.stringify(marked.result.walkthrough)),
      ).toMatchObject({
        status: "ok",
        result: { ending: "home", steps: 7 },
      });
      expect(search()).toMatchObject({
        refusal: { code: "INCOMPLETE" },
        result: { complete: false, stopped: "unsupported retrieval dependencies" },
      });
    }
    if (pack === bellwater) {
      expect(route[0]).toEqual({ player: 1, kind: "pickup", objectId: "bellwater.key" });
      expect(search("--max-positions", "24")).toMatchObject({
        refusal: { code: "INCOMPLETE" },
        result: {
          complete: false,
          stopped: "max-positions",
          positions: 24,
          attempts: 23,
          shortest: null,
          forcedWin: null,
          walkthrough: null,
          routes: {
            goals: [
              { goal: "bell", attainable: true, walkthrough: route.slice(0, -1) },
              { goal: "stone", attainable: null },
              { goal: "home", attainable: null },
            ],
          },
        },
      });
    }
  }
});
