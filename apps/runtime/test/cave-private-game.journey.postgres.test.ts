// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: A player using only the published client can talk to, give to and hear the cave's
//   characters, and the world's owner can copy the game.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const player = `
import { PrivateGameClient, privateGameRefusalCodes, selectNarratorVoice } from "@clockgrove/client";
const client = new PrivateGameClient(process.argv[2]);
const { answer, token } = await client.start();
const game = [answer.gameId, token];
const act = action => client.act(...game, action);
const walk = async (...exits) => { for (const exit of exits) await act({ kind: "move", exit }); };
const refusals = [];
for (const action of [
  { kind: "talk", characterId: "bellwater.nobody" },
  { kind: "give", objectId: "bellwater.fork", characterId: "bellwater.hermit" },
  { kind: "talk", characterId: "bellwater.tinker" },
]) {
  const { refusal } = await act(action);
  refusals.push([refusal.code, privateGameRefusalCodes.includes(refusal.code), "unknownCode" in refusal]);
}
const talked = await act({ kind: "talk", characterId: "bellwater.hermit", topic: "the fork" });
const said = await act({ kind: "say", text: "I will find it." });
await walk("mouth", "seep", "choir");
await act({ kind: "pickup", objectId: "bellwater.fork" });
await walk("seep", "mouth", "hut");
const gave = await act({ kind: "give", objectId: "bellwater.fork", characterId: "bellwater.hermit" });
await act({ kind: "pickup", objectId: "bellwater.key" });
await walk("mouth", "stairs", "ledge", "gallery");
const away = await act({ kind: "wait" });
const before = (await client.journal(...game)).journal.length;
const feed = client.perceptions(...game, { after: before, waitMs: 10000 });
const waited = await act({ kind: "wait" });
const arrived = await feed;
const latest = (await client.journal(...game)).journal.length;
const quiet = await client.perceptions(...game, { after: latest, waitMs: 200 });
const { journal } = await client.journal(...game);
// The world's owner copies the whole game; the copy is read with its own token.
const copied = await client.copy(answer.gameId, process.env.LOCAL_OWNER, journal.length);
const state = ({ turn, look, inventory }) => ({ turn, place: look.name, inventory: inventory.map(({ id }) => id) });
const original = state(await client.current(...game));
const copy = state(await client.current(copied.answer.gameId, copied.token));
console.log(JSON.stringify({
  guestId: answer.guestId, people: answer.people, refusals,
  voice: selectNarratorVoice(talked.narrator, "plain").id,
  talked: talked.speech, said: said.speech, gave: gave.speech,
  away: away.people, waited: waited.people, before, arrived, quiet,
  original, copy, separate: copied.answer.gameId !== answer.gameId,
  perceptions: journal.filter(entry => entry.kind === "perception")
}));
`;

/** Install the packed client into a scratch directory with `script` beside it. */
async function install(work: string, script: string) {
  const build = fileURLToPath(
    new URL("../../../packages/client/release/pack.mjs", import.meta.url),
  );
  const { stdout } = await run(process.execPath, [build, join(work, "out")]);
  const installed = join(work, "node_modules/@clockgrove/client");
  await mkdir(installed, { recursive: true });
  await run("tar", [
    "-xzf",
    stdout.trim().split("\n").at(-1)!,
    "--strip-components=1",
    "-C",
    installed,
  ]);
  const path = join(work, "play.mjs");
  await writeFile(path, script);
  return path;
}

/** Run a local world on `pack` with its games kept in `work`, until `use` settles. */
async function serve<T>(pack: string, work: string, use: (world: LocalWorldReady) => Promise<T>) {
  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const workerScript = process.env.CLOCKGROVE_TEST_LOCAL_WORKER;
  const running = runLocalWorld(
    {
      ...(workerScript && { workerScript }),
      pack,
      port: 0,
      privateGameDirectory: join(work, "state"),
      sessionMs: 5 * 60_000,
    },
    ready.resolve,
    stop.promise,
    "",
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("Local world stopped before ready");
    return await use(world);
  } finally {
    stop.resolve();
    await running;
  }
}

it("plays a Bellwater cave with its characters through only the packed client", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "cave-client-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const script = await install(work, player);
  await serve(
    fileURLToPath(
      new URL("../../../packages/simulator/test/fixtures/cave-engine", import.meta.url),
    ),
    work,
    async (world) => {
      const result = await run(process.execPath, [script, world.origin], {
        cwd: work,
        env: { ...process.env, LOCAL_OWNER: world.owner.credential },
      });
      const { guestId, original, copy, separate, ...output } = JSON.parse(result.stdout);
      const hermit = { id: "bellwater.hermit", name: "hermit", kind: "inhabitant" };
      const tinker = { id: "bellwater.tinker", name: "tinker", kind: "inhabitant" };
      const you = { id: guestId, name: "you", kind: "visitor" };
      const request =
        "The tinker took my tuning fork for his choir. Listen by the seep and bring it back to me, will you?";
      const clue =
        "Hear that low note? Take just the key and lantern up the stairs, past the ledge and gallery. Cross the span, carry the lit lantern through the kiln and melt the wax latch at the well for the pearl stone.";
      const said = "I will find it.";
      const heard = (cause: number, perception: object) => ({
        kind: "perception",
        cause,
        perception,
      });
      expect(output).toEqual({
        people: [hermit],
        voice: "plain",
        refusals: [
          ["unknown-character", true, false],
          ["not-held", true, false],
          ["not-present", true, false],
        ],
        talked: [{ speaker: hermit, text: request }],
        said: [{ speaker: you, text: said }],
        gave: [{ speaker: hermit, text: clue }],
        away: [],
        waited: [tinker],
        before: 22,
        arrived: {
          perceptions: [
            { position: 24, cause: 23, perception: { kind: "arrived", person: tinker } },
          ],
        },
        quiet: { perceptions: [] },
        perceptions: [
          heard(2, { kind: "speech", speaker: hermit, text: request }),
          heard(4, { kind: "speech", speaker: you, text: said }),
          heard(13, { kind: "speech", speaker: hermit, text: clue }),
          heard(19, { kind: "arrived", person: tinker }),
          heard(21, { kind: "left", person: tinker }),
          heard(23, { kind: "arrived", person: tinker }),
        ],
      });
      expect(separate).toBe(true);
      expect(original.inventory).toEqual(["bellwater.key"]);
      expect(copy).toEqual(original);
    },
  );
}, 240_000);
