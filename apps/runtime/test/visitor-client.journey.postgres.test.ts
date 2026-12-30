// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A packed client joins, speaks, walks three places and reads its own map and refusals
//   in a local world.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { mintTestOwnerToken } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const visitor = `
import { WorldClient } from "@clockgrove/client";
const client = new WorldClient(process.argv[2]);
const scope = JSON.parse(process.argv[3]);
const player = { scope, credential: async () => process.env.LOCAL_PLAYER };
const owner = { scope, credential: async () => process.env.LOCAL_OWNER };
const third = { scope, credential: async () => process.env.LOCAL_THIRD };
const signal = new AbortController().signal;
let calls = 0;
const switched = await client.joinVisitor({
  scope,
  credential: async () => ++calls === 1 ? process.env.LOCAL_OWNER : process.env.LOCAL_PLAYER,
});
const before = await client.moveVisitor(player, "north");
const host = await client.joinVisitor(owner);
const guest = await client.joinVisitor(third);
// The summary reads only transactions below the cluster's snapshot xmin, which a concurrent
// transaction elsewhere can hold back; wait until the last command's event is readable.
const summaryThrough = async ({ commandId }) => {
  const last = commandId + ":event:0";
  for (let tries = 0; ; tries++) {
    const summary = await client.readAwaySummary(owner.credential, scope, signal);
    if (summary.readThroughEventId === last) return summary;
    if (tries === 200) throw new Error(last + " never became readable: " + summary.readThroughEventId);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const initial = await summaryThrough(guest);
await client.markSummaryRead(owner.credential, scope, initial.readThroughEventId, signal);
const join = await client.joinVisitor(player);
const missing = await client.moveVisitor(player, "west");
const say = await client.sayVisitor(player, "Hello!");
const emote = await client.emoteVisitor(player, "waves");
const whisper = await client.whisperVisitor(player, "persona-owner", "Follow me.");
const privateLine = await client.whisperVisitor(player, "persona-test-owner", "For you alone.");
const gallery = await client.moveVisitor(player, "north");
const distant = await client.sayVisitor(player, "Out of earshot.");
const tower = await client.moveVisitor(player, "up");
const { places } = await client.readVisitorMap(player.credential, scope, new AbortController().signal);
await client.moveVisitor(player, "down");
const back = await client.moveVisitor(player, "south");
const again = await client.moveVisitor(player, "north");
const returned = await client.moveVisitor(owner, "north");
const { items } = await summaryThrough(returned);
const entries = [];
for (const item of items) {
  for (const source of item.sources) {
    entries.push((await client.readWhy(owner.credential, source, signal)).entry);
  }
}
console.log(JSON.stringify({
  switched, before, missing, host, guest, join, say, emote, whisper, privateLine, gallery,
  distant, tower, places, back, again, returned, entries,
  items: items.map(({ text, category, sources }) => ({ text, category, sources })),
}));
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
  const issuer = {
    issuer: "https://fixture-test-issuer.example",
    audience: "clockgrove-local-fixture",
  };
  const subject = "fixture-test-owner";
  const key = randomBytes(32).toString("base64url");
  const sessionMs = 5 * 60_000;
  const running = runLocalWorld(
    {
      pack,
      port: 0,
      privateGameDirectory: join(work, "state"),
      sessionMs,
      testOwner: { issuer, subject, key },
    },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("Local world stopped before ready");
    const { token } = await mintTestOwnerToken(
      issuer,
      subject,
      JSON.stringify({ [issuer.issuer]: key }),
      sessionMs / 1000,
    );
    const result = await run(
      process.execPath,
      [script, world.origin, JSON.stringify(world.scope)],
      {
        cwd: work,
        env: {
          ...process.env,
          LOCAL_THIRD: token,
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
      guest: hall,
      privateLine: hall,
      distant: { status: "committed", visitorSpaceId: "beacon.gallery" },
      back: hall,
      again: { status: "committed", visitorSpaceId: "beacon.gallery" },
      returned: { status: "committed", visitorSpaceId: "beacon.gallery" },
      join: hall,
      say: hall,
      emote: hall,
      whisper: hall,
      gallery: { status: "committed", visitorSpaceId: "beacon.gallery" },
      tower: { status: "committed", visitorSpaceId: "beacon.tower" },
    });
    const item = (text: string, category: string, ...commands: { commandId: string }[]) => ({
      text,
      category,
      sources: commands.map(({ commandId }) => ({
        ...world.scope,
        eventId: `${commandId}:event:0`,
      })),
    });
    // The reader returned in the gallery but was in the hall throughout the unread interval.
    const expected = [
      item("persona-player left beacon.hall.", "movement", output.again, output.gallery),
      item("persona-player moved into beacon.hall.", "movement", output.back),
      item("persona-player whispered: Follow me.", "routine", output.whisper),
      item("persona-player emoted: waves", "routine", output.emote),
      item("persona-player said: Hello!", "routine", output.say),
      item("persona-player joined beacon.hall.", "movement", output.join),
    ];
    expect(output.items).toEqual(expected);
    expect(output.entries).toEqual(
      expected.flatMap(({ sources }) => sources.map(({ eventId }) => ({ kind: "event", eventId }))),
    );
    expect(output.places).toEqual([
      {
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        light: "daylight",
        exits: [
          { name: "north", taken: true, to: "beacon.gallery" },
          { name: "east", taken: false },
        ],
      },
      {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        light: "daylight",
        exits: [
          { name: "south", taken: false, to: "beacon.hall" },
          { name: "up", taken: true, to: "beacon.tower" },
        ],
      },
      {
        spaceId: "beacon.tower",
        name: "Lantern room",
        light: "daylight",
        exits: [{ name: "down", taken: false, to: "beacon.gallery" }],
      },
    ]);
  } finally {
    stop.resolve();
    await running;
  }
});
