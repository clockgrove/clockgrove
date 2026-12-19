import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const visitor = `
import { WorldClient } from "@clockgrove/client";
const client = new WorldClient(process.argv[2]);
const scope = JSON.parse(process.argv[3]);
const player = { scope, credential: async () => process.env.LOCAL_PLAYER };
const owner = { scope, credential: async () => process.env.LOCAL_OWNER };
let calls = 0;
const switched = await client.joinVisitor({
  scope,
  credential: async () => ++calls === 1 ? process.env.LOCAL_OWNER : process.env.LOCAL_PLAYER,
});
const before = await client.moveVisitor(player, "north");
const host = await client.joinVisitor(owner);
const join = await client.joinVisitor(player);
const missing = await client.moveVisitor(player, "west");
const say = await client.sayVisitor(player, "Hello!");
const emote = await client.emoteVisitor(player, "waves");
const whisper = await client.whisperVisitor(player, "persona-owner", "Follow me.");
const gallery = await client.moveVisitor(player, "north");
const tower = await client.moveVisitor(player, "up");
const { places } = await client.readVisitorMap(player.credential, scope, new AbortController().signal);
console.log(JSON.stringify({ switched, before, missing, host, join, say, emote, whisper, gallery, tower, places }));
`;

it("walks and speaks in a shared lighthouse using only the packed client", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "visitor-client-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  await writeLighthouseGame(
    pack,
    { points: [{ id: "charts", when }], win: { points: ["charts"] } },
    "cyclic",
  );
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
  const script = join(work, "visit.mjs");
  await writeFile(script, visitor);

  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const running = runLocalWorld(
    { pack, port: 0, privateGameDirectory: join(work, "state"), sessionMs: 5 * 60_000 },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("Local world stopped before ready");
    const result = await run(
      process.execPath,
      [script, world.origin, JSON.stringify(world.scope)],
      {
        cwd: work,
        env: {
          ...process.env,
          LOCAL_PLAYER: world.player.credential,
          LOCAL_OWNER: world.owner.credential,
        },
      },
    );
    const output = JSON.parse(result.stdout);
    const hall = { status: "committed", visitorSpaceId: "beacon.hall", eventCount: 1 };
    expect(output).toMatchObject({
      switched: {
        status: "refused",
        refusal: {
          code: "authorization_refused",
          reason: "You do not have permission to visit this world.",
        },
      },
      before: {
        status: "refused",
        refusal: { code: "not-joined", reason: "Join as a visitor first." },
      },
      missing: {
        status: "refused",
        refusal: { code: "no-exit", reason: "There is no such exit here." },
      },
      host: hall,
      join: hall,
      say: hall,
      emote: hall,
      whisper: hall,
      gallery: { status: "committed", visitorSpaceId: "beacon.gallery" },
      tower: { status: "committed", visitorSpaceId: "beacon.tower" },
    });
    expect(output.places).toEqual([
      {
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        exits: [
          { name: "north", taken: true, to: "beacon.gallery" },
          { name: "east", taken: false },
        ],
      },
      {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        exits: [
          { name: "south", taken: false, to: "beacon.hall" },
          { name: "up", taken: true, to: "beacon.tower" },
        ],
      },
      {
        spaceId: "beacon.tower",
        name: "Lantern room",
        exits: [{ name: "down", taken: false, to: "beacon.gallery" }],
      },
    ]);
  } finally {
    stop.resolve();
    await running;
  }
});
