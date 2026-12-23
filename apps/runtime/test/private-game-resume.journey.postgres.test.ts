import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SignJWT } from "jose";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const jwt = /eyJ[\w-]+\.[\w-]+\.[\w-]+/u;

const before = `
import { PrivateGameClient } from "@clockgrove/client";
const client = new PrivateGameClient(process.argv[2]);
const { answer, identity, token } = await client.startHosted(process.env.HOST);
const hammer = "beacon.hammer";
const taken = await client.act(answer.gameId, token, { kind: "pickup", objectId: hammer });
const dropped = await client.act(answer.gameId, token, { kind: "drop", objectId: hammer });
// A guest with assists on is resumed too: the resumed answer carries \`assists: true\`.
await client.setAssists(answer.gameId, token, true);
console.log(JSON.stringify({
  gameId: answer.gameId, guestId: answer.guestId, subject: identity.subject,
  turns: [taken.turn, dropped.turn], outcomes: [taken.outcome, dropped.outcome]
}));
`;

const after = `
import { PrivateGameClient } from "@clockgrove/client";
const { HOST, PLAYER, FORGED, GAME, UNKNOWN } = process.env;
const client = new PrivateGameClient(process.argv[2]);
const why = (call) => call.then(() => "accepted", ({ status, reason }) => [status, reason]);
const resumed = await client.resume(GAME, HOST);
const won = await client.act(GAME, resumed.token, { kind: "move", exit: "north" });
const { journal } = await client.journal(GAME, resumed.token);
const other = await client.startHosted(PLAYER);
const plain = await client.start();
console.log(JSON.stringify({
  resumed: [resumed.answer.guestId, resumed.identity.subject, resumed.answer.turn, resumed.assists],
  won: [won.turn, won.outcome],
  journal,
  ended: await why(client.resume(GAME, HOST)),
  otherHost: await why(client.resume(other.answer.gameId, HOST)),
  otherCaller: await why(client.resume(GAME, PLAYER)),
  guestToken: await why(client.resume(GAME, resumed.token)),
  forged: await why(client.resume(GAME, FORGED)),
  unknown: await why(client.resume(UNKNOWN, HOST)),
  plain: typeof plain.token === "string" && plain.token.length > 0
}));
`;

// Packs @clockgrove/client as it is published and installs it beside the scripts under `work`.
async function installPackedClient(work: string) {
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
}

it("resumes a hosted guest's game in a new process and refuses everyone else", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "game-resume-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  await writeLighthouseGame(
    pack,
    {
      points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" }, value: 4 }],
      maximumScore: 6,
      win: { points: ["charts"] },
    },
    "cyclic",
  );
  await installPackedClient(work);
  await writeFile(join(work, "before.mjs"), before);
  await writeFile(join(work, "after.mjs"), after);
  const forged = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("https://stranger.example")
    .setAudience("clockgrove")
    .setSubject("stranger")
    .setExpirationTime("5m")
    .sign(randomBytes(32));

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
    const HOST = world.owner.credential;
    const first = await run(process.execPath, [join(work, "before.mjs"), world.origin], {
      cwd: work,
      env: { ...process.env, HOST },
    });
    expect(first.stdout).not.toMatch(jwt);
    const started = JSON.parse(first.stdout);
    expect(started).toEqual({
      gameId: expect.any(String),
      guestId: expect.any(String),
      subject: expect.any(String),
      turns: [1, 2],
      outcomes: ["playing", "playing"],
    });

    const second = await run(process.execPath, [join(work, "after.mjs"), world.origin], {
      cwd: work,
      env: {
        ...process.env,
        HOST,
        PLAYER: world.player.credential,
        FORGED: forged,
        GAME: started.gameId,
        UNKNOWN: randomUUID(),
      },
    });
    const { journal, ...resumed } = JSON.parse(second.stdout);
    const notHost = [403, "Only the program that started this game can resume it."];
    expect(resumed).toEqual({
      resumed: [started.guestId, started.subject, 2, true],
      won: [3, "won"],
      ended: [409, "This game has ended."],
      otherHost: notHost,
      otherCaller: notHost,
      guestToken: notHost,
      forged: [401, "This world does not trust the caller."],
      unknown: notHost,
      plain: true,
    });
    expect(journal.map((entry: { kind: string }) => entry.kind)).toEqual([
      "started",
      "action",
      "action",
      "action",
      "point",
    ]);
    expect(journal[0]).toMatchObject({ gameId: started.gameId, guestId: started.guestId });
    // With no visitor ever joined, an action without `by` is the starting guest's.
    expect(
      journal
        .filter((entry: { kind: string }) => entry.kind === "action")
        .map((entry: { action: { kind: string }; by?: string }) => [entry.action.kind, entry.by]),
    ).toEqual([
      ["pickup", undefined],
      ["drop", undefined],
      ["move", undefined],
    ]);
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);
