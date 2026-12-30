import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import engine from "../../../scripts/private-game-engine.json" with { type: "json" };

registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith("file:")) {
      const name = relative(process.cwd(), fileURLToPath(result.url)).replaceAll("\\", "/");
      assert(!Object.hasOwn(engine, name), "Loaded " + name + " from " + context.parentURL);
    }
    return result;
  },
});

const { runCommand } = await import("../../simulator/cli/args.ts");
const { COMMANDS } = await import("../../simulator/cli/commands/index.ts");
async function run(...args) {
  const reply = await runCommand(args, COMMANDS);
  assert.equal(reply.status, "ok", args.join(" ") + " " + JSON.stringify(reply.refusal));
  return reply.result;
}
const scratch = process.argv[2];
const brief = join(scratch, "brief.json");
await writeFile(
  brief,
  JSON.stringify({
    format: "world-brief/1",
    name: "A standoff",
    pitch: "A visitor meets a keeper.",
    view: { dimension: "2d" },
    player: {},
    actors: [{}],
    landmarks: [{ at: [0, 0] }, { at: [10, 0] }],
    quest: [],
    confrontations: [
      {
        id: "actor-1",
        kind: "standoff",
        resident: "actor-1",
        at: "landmark-1",
        trigger: { kind: "interact" },
        tell: "The keeper looks away.",
        outcomes: {
          win: { playerTo: "landmark-1", residentTo: "landmark-2", memory: "I yielded." },
          lose: { playerTo: "landmark-2", residentTo: "landmark-1", memory: "They retreated." },
        },
      },
    ],
  }),
);
await run("pack", "from-brief", "--brief", brief, "--out", join(scratch, "generated"));
const directory = "worlds/fixture";
const artifact = join(scratch, "artifact");
await run("pack", "validate", "--pack", directory);
await run("pack", "build", "--pack", directory, "--out", artifact);
await run("pack", "test", "--artifact", artifact);
await run("simulate", "scenario", "neutral-conformance", "--runtime", "node");
const state = join(scratch, "state");
await run("simulate", "seed", "--pack", directory, "--out", state);
await run(
  "simulate",
  "command",
  "--state",
  state,
  "--command",
  JSON.stringify({ type: "world.weather.set", version: 2, payload: { rainIntensity: 0 } }),
);
await run("simulate", "advance", "--state", state, "--to", "170000");
assert.equal((await run("simulate", "verify", "--bundle", state)).steps, 2);
await run("simulate", "diff", state, state);

const { loadPack } = await import("../../simulator/test/conformance/pack-source.ts");
const { checkValidateAndBuild, checkSeedGenesis, ports } = await import(
  "../../simulator/test/conformance/checks.ts"
);
const pack = await loadPack(directory);
const { artifact: ref, source } = await checkValidateAndBuild(pack);
await checkSeedGenesis(pack, { artifact: ref, source });
const { seedGenesis } = await import("../../simulator/src/genesis.ts");
const { createInMemoryWorldHost } = await import("../../simulator/src/host.ts");
const seed = await seedGenesis({ artifact: ref, source }, ports);
assert(seed.ok);
const host = await createInMemoryWorldHost(
  { artifact: ref, source, genesis: seed.value.bundle },
  ports,
);
assert.equal((await host.snapshot()).stateHash, seed.value.bundle.finalStateHash);
const { media } = await import("../src/media.mjs");
await media([
  "scenes",
  "--pack",
  "examples/world-packs/shared-lighthouse",
  "--limit-microusd",
  "0",
]);
