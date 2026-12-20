import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { createPrivateGameWorld } from "../src/index.js";
import { caveFixture } from "./cave-fixture.js";

const { definition } = await caveFixture();
let issued = 0;
const issuer = {
  issue() {
    issued++;
    return { gameId: `game-${issued}`, guestId: `guest-${issued}` };
  },
};
const world = createPrivateGameWorld(definition, issuer);
const cave = world.cave(issuer);

it("binds a private copy to its issued guest and checks the host journal on resume", () => {
  expect(() => world.cave({ ...issuer })).toThrow("Untrusted game issuer");
  const first = cave.start();
  const second = cave.start();
  expect(first.act("go mouth")).toEqual({ ok: false, reason: "Bring the key." });
  first.act("take key");
  expect(first.journal()).toMatchObject([
    { mode: "private", gameId: "game-1", actor: "guest-1", turn: 1, command: "take key" },
  ]);
  expect(second.view().inventory).toEqual([]);
  expect(second.act("take key").ok).toBe(true);
  expect(cave.resume(first, first.journal()).view().inventory).toEqual(["key"]);
  expect(() => cave.resume(second, first.journal())).toThrow("Inconsistent cave journal");
});

it("recalls an abandoned key, preserves its holder's treasure and replays a shared victory", () => {
  const board = cave.shared("mine");
  const a = decodeOpaqueId("alice", "SubjectId");
  const b = decodeOpaqueId("bob", "SubjectId");
  const alice = board.visitor(a);
  const bob = board.visitor(b);
  alice.act("take key");
  expect(bob.act("take key").ok).toBe(false);
  alice.act("go mouth");
  alice.act("take singing stone");
  expect(bob.view()).toMatchObject({
    goal: "Bring the singing stone home.",
    remaining: ["singing stone"],
    inventory: [],
    score: 0,
  });
  bob.act("recall key");
  expect(board.journal()[3]).toMatchObject({
    mode: "shared",
    actor: "bob",
    events: [
      { kind: "recall", holder: "alice", itemId: "cave.key" },
      { kind: "walk", actorId: "cave.tinker", place: "cave.mouth" },
    ],
  });
  expect(alice.view()).toMatchObject({ place: "cave.hut", inventory: ["singing stone"] });
  expect(bob.act("take key").ok).toBe(true);
  alice.act("deposit singing stone");
  expect(alice.view()).toMatchObject({ score: 1, credit: 1, remaining: [], won: true });
  expect(bob.view()).toMatchObject({ score: 1, credit: 0, inventory: ["key"], won: true });
  const history = board.journal();
  expect(history.map((r) => r.actor)).toEqual([a, a, a, b, b, a]);
  const replay = cave.shared("mine", history);
  expect(replay.visitor(a).view()).toEqual(alice.view());
  expect(replay.visitor(b).view()).toEqual(bob.view());
  expect(() => cave.shared("mine", history.with(3, { ...history[3]!, events: [] }))).toThrow(
    "Inconsistent cave journal",
  );
});
