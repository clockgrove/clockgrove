import { expect, it, onTestFinished } from "vitest";
import { writeSharedCave } from "../fixtures/winnability.js";
import { readEnvelope, runExecutable, temporaryDirectory, unguarded } from "./helpers.js";

async function check(
  variant: Parameters<typeof writeSharedCave>[1],
  maximum?: number,
  options?: Parameters<typeof writeSharedCave>[3],
) {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeSharedCave(path, variant, maximum, options);
  const run = await runExecutable(["pack", "winnability", "--pack", path]);
  expect(run.stderr).toBe("");
  const envelope = readEnvelope(run.stdout);
  expect(run.exitCode).toBe(envelope.exitCode);
  return envelope;
}

const move = (exit: string) => ({ kind: "move", exit });
const down = ["mouth", "seep", "stairs", "ledge", "gallery"].map(move);

it("proves the two-visitor cave stays winnable whoever acts, joins or leaves", async () => {
  const { exitCode, result } = await check("cave");
  expect(exitCode).toBe(0);
  expect(result).toEqual({
    walkthrough: [{ kind: "light", target: "cave.lantern" }],
    visitors: 2,
    positions: 3876,
    routes: unguarded("quiet"),
  });
});

it("names where a departing finder leaves the other visitor trapped, and the route there", async () => {
  const { exitCode, refusal, result } = await check("trap");
  expect(exitCode).toBe(1);
  expect(refusal?.code).toBe("TRAPPED");
  expect(refusal?.path).toBe("game.visitors");
  expect(refusal?.message).toBe(
    "The visitors who remain cannot win: guest-2 in hut holding nothing; stone in ledge. " +
      "Route: guest-2 joins, guest-1 moves mouth, guest-1 moves seep, guest-1 moves stairs, " +
      "guest-1 moves ledge, guest-1 moves gallery, guest-1 touches, guest-1 takes stone, " +
      "guest-1 moves ledge, guest-1 leaves.",
  );
  const lasting =
    "The stone can never again be in gallery, hut, mouth, seep or stairs, nor be held by guest-1 or guest-2.";
  expect(result).toEqual({
    how: {
      lost: [{ goal: "win", kind: "win" }],
      lasting: [lasting],
      words: `After it, the win can no longer be reached. ${lasting}`,
    },
    position: {
      visitors: [{ visitor: "guest-2", spaceId: "cave.hut", holding: [] }],
      things: [{ id: "cave.stone", spaceId: "cave.ledge" }],
      turns: 8,
    },
    route: [
      { visitor: "guest-2", join: true },
      ...down.map((action) => ({ visitor: "guest-1", action })),
      { visitor: "guest-1", action: { kind: "touch" } },
      { visitor: "guest-1", action: { kind: "pickup", objectId: "visitor-object-0" } },
      { visitor: "guest-1", action: move("ledge") },
      { visitor: "guest-1", leave: true },
    ],
  });
});

it("passes the same trap for one visitor, who can always drop the stone they found", async () => {
  const { exitCode, result } = await check("trap", 1);
  expect(exitCode).toBe(0);
  expect(result).toEqual({
    walkthrough: [
      ...down,
      { kind: "touch" },
      { kind: "pickup", objectId: "visitor-object-0" },
      { kind: "drop", objectId: "visitor-object-0" },
    ],
    routes: unguarded("home"),
  });
});

it("finds the stone by whatever its found condition allows, the referee too", async () => {
  for (const [found, deed] of [
    ["listen", "listens"],
    ["referee", "asks the referee and finds"],
  ]) {
    const { exitCode, refusal } = await check("trap", 2, { found: [found!] });
    expect(exitCode).toBe(1);
    expect(refusal?.message).toContain(
      `guest-1 moves gallery, guest-1 ${deed}, guest-1 takes stone`,
    );
  }
});

it("finds the visitor trapped by a gift they can neither carry away nor put down", async () => {
  const { exitCode, refusal, result } = await check("gift");
  // Only guest-1 could take the lantern back from guest-2 and put it down, leaving guest-2 free
  // to walk out to the mouth; the lantern itself never leaves the hut.
  const lasting = [
    "The lantern can never again lie in hut, nor be held by guest-1.",
    "guest-2 can never reach mouth.",
  ];
  expect((result as { how: unknown }).how).toEqual({
    lost: [{ goal: "win", kind: "win" }],
    lasting,
    words: `After it, the win can no longer be reached. ${lasting.join(" ")}`,
  });
  expect(exitCode).toBe(1);
  expect(refusal?.code).toBe("TRAPPED");
  expect(refusal?.message).toBe(
    "The visitors who remain cannot win: guest-2 in hut holding lantern; lantern held by guest-2. " +
      "Route: guest-2 joins, guest-1 takes lantern, guest-1 gives lantern to visitor-person-2, " +
      "guest-1 leaves.",
  );
});

it("keeps apart two rooms of one name in what the gift trap loses", async () => {
  const { exitCode, result } = await check("gift", 2, { alike: true });
  expect(exitCode).toBe(1);
  expect((result as { how: { lasting: unknown } }).how.lasting).toEqual([
    "The lantern can never again be in hut (cave.mouth), nor lie in hut (cave.hut), nor be held by guest-1.",
    "guest-2 can never reach hut (cave.mouth).",
  ]);
});

it("finds the gift trap when a group named as the lantern's id makes visitors name it", async () => {
  const { exitCode, refusal } = await check("gift", 2, { group: "cave.lantern" });
  expect(exitCode).toBe(1);
  expect(refusal?.code).toBe("TRAPPED");
  expect(refusal?.message).toBe(
    "The visitors who remain cannot win: guest-2 in hut holding lantern; lantern held by guest-2; " +
      "stone in hut. Route: guest-2 joins, guest-1 takes lantern, guest-1 gives lantern to " +
      "visitor-person-2, guest-1 leaves.",
  );
});

it("keeps apart a visitor whom a binding forbids to pick things up", async () => {
  expect((await check("carry")).exitCode).toBe(0);
  const { exitCode, refusal } = await check("carry", 2, { deny: "guest-2" });
  expect(exitCode).toBe(1);
  expect(refusal?.message).toBe(
    "The visitors who remain cannot win: guest-2 in hut holding nothing; stone in gallery. " +
      "Route: guest-2 starts.",
  );
});
