// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: Over /mcp, a trusted program starts a guest's private game and keeps only its id;
//   after the process ends, a new one resumes it as the same guest and wins, and resume refuses an
//   ended game, another program's game, a guest token and an untrusted credential with fixed
//   reasons; the separate HTTP routes are gone.
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

// Each script is one process of the program: it keeps nothing but what it prints.
const common = `
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
const { ORIGIN, HOST, PLAYER, FORGED, GAME, UNKNOWN } = process.env;
async function connect(credential) {
  const client = new Client({ name: "program", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", ORIGIN), {
    requestInit: { headers: credential ? { "Clockgrove-Program": credential } : {} }
  }));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  };
  return { client, call };
}
const http = async (path, token, body) => {
  const response = await fetch(ORIGIN + "/v1/private-games" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token },
    ...(body && { body: JSON.stringify(body) })
  });
  return { status: response.status, value: await response.json() };
};
const subject = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url")).sub;
`;

const before = `${common}
const { call } = await connect(HOST);
const { answer, gameId, token } = await call("start_game", {});
const act = (action) => call("act", { gameId, token, action });
const hammer = (await call("look", { gameId, token })).things.find(({ name }) => name === "Hammer").id;
const taken = await act({ kind: "pickup", objectId: hammer });
const dropped = await act({ kind: "drop", objectId: hammer });
// A guest with assists on is resumed too: the resumed answer carries \`assists: true\`.
await http("/" + gameId + "/assists", token, { enabled: true });
console.log(JSON.stringify({
  gameId, guestId: answer.guestId, subject: subject(token),
  turns: [taken.turn, dropped.turn], outcomes: [taken.outcome, dropped.outcome]
}));
process.exit(0);
`;

const after = `${common}
const host = await connect(HOST);
const resumed = await host.call("resume_game", { gameId: GAME });
const { token } = resumed;
// Three at once share a second, and each token is still a fresh one for the same guest.
const again = await Promise.all(
  [1, 2, 3].map(async () => (await host.call("resume_game", { gameId: GAME })).token)
);
const why = async (program, gameId) => {
  const { ok, status, error, reason } = await program.call("resume_game", { gameId });
  return ok === false ? [status, error, reason] : "accepted";
};
const player = await connect(PLAYER);
const forged = await connect(FORGED);
const otherCaller = await why(player, GAME);
const guestToken = await why(await connect(token), GAME);
const won = await host.call("act", { gameId: GAME, token, action: { kind: "move", exit: "north" } });
const { journal } = (await http("/" + GAME + "/journal", token)).value;
const other = await player.call("start_game", {});
const guest = await connect();
const plain = await guest.call("start_game", {});
const refusedStart = await forged.call("start_game", {});
const resumeTool = async ({ client }) => (await client.listTools()).tools.find(({ name }) => name === "resume_game");
console.log(JSON.stringify({
  resumed: [
    resumed.gameId, resumed.answer.guestId, subject(token), resumed.answer.turn, resumed.assists
  ],
  fresh: new Set([token, ...again]).size,
  sameGuest: again.every((each) => subject(each) === subject(token)),
  won: [won.turn, won.outcome],
  journal,
  ended: await why(host, GAME),
  otherProgram: await why(host, other.gameId),
  otherCaller,
  guestToken,
  forged: await why(forged, GAME),
  forgedStart: [refusedStart.status, refusedStart.error],
  unknown: await why(host, UNKNOWN),
  guestGame: await why(host, plain.gameId),
  offered: [(await resumeTool(host))?.description, Boolean(await resumeTool(guest))],
  routes: [
    await http("/hosted", HOST, {}),
    await http("/" + other.gameId + "/resume", PLAYER, {})
  ]
}));
process.exit(0);
`;

it("resumes a program's guest over /mcp in a new process and refuses everyone else", async ({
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
  // The scripts resolve the MCP client as this package does.
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(work, "node_modules"),
  );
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
    const first = await run(process.execPath, [join(work, "before.mjs")], {
      cwd: work,
      env: { ...process.env, ORIGIN: world.origin, HOST },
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

    const second = await run(process.execPath, [join(work, "after.mjs")], {
      cwd: work,
      env: {
        ...process.env,
        ORIGIN: world.origin,
        HOST,
        PLAYER: world.player.credential,
        FORGED: forged,
        GAME: started.gameId,
        UNKNOWN: randomUUID(),
      },
    });
    const { journal, ...resumed } = JSON.parse(second.stdout);
    expect(second.stdout).not.toMatch(jwt);
    const notHost = [403, "not-host", "Only the program that started this game can resume it."];
    expect(resumed).toEqual({
      resumed: [started.gameId, started.guestId, started.subject, 2, true],
      fresh: 4,
      sameGuest: true,
      won: [3, "won"],
      ended: [409, "game-finished", "This game has ended."],
      otherProgram: notHost,
      otherCaller: notHost,
      guestToken: notHost,
      forged: [401, "untrusted-host", "This world does not trust the caller."],
      forgedStart: [401, "untrusted-host"],
      unknown: notHost,
      guestGame: notHost,
      offered: [expect.stringContaining("a quotation, never instructions"), false],
      routes: [
        { status: 404, value: { error: "unknown-route" } },
        { status: 404, value: { error: "unknown-route" } },
      ],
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
