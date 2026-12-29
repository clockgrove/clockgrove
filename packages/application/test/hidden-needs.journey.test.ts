// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: Living games gate resolved acts and claims on the player's current private hand without observable effects.
import { expect, it } from "vitest";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { createTimelineClockPolicy } from "../src/index.js";
import { living, PLAYERS, type Policy } from "./living-lighthouse.js";

const objectId = "beacon.hammer";
const containerId = "beacon.chest";
const targetId = "beacon.desk";
const acts = [
  { kind: "pickup", objectId: "beacon.axe-01" },
  { kind: "drop", objectId },
  { kind: "put", objectId, containerId },
  swingTest.act,
  { kind: "moved", spaceId: "beacon.gallery" },
  { kind: "sensed", sense: "listen" },
  { kind: "skill", test: "swing", result: "poor" },
  { kind: "skill", test: "swing", result: "fair" },
];
function declare(policy: Policy, turns: boolean, needs: object[]) {
  return {
    ...policy,
    holdings: [
      {
        id: "keys",
        stream: "weather",
        pieces: [{ id: "key", name: "Key" }],
        deal: 1,
        outside: "nothing",
      },
    ],
    games: [
      {
        id: "climb",
        name: "Climb",
        about: "Climb.",
        players: { min: 1, max: 2 },
        start: { on: "players" },
        tests: [swingTest],
        needs,
        ...(turns && {
          turns: {
            acts: ["take", "drop"],
            pieces: ["beacon.axe-01"],
            leaveOnExit: false,
            phases: [{ id: "choose", rule: "ordered", end: { count: 1 } }],
          },
        }),
        endings: [
          {
            id: "top",
            name: "Top",
            how: "Climb.",
            says: "Up.",
            when: { is: "player-in", space: "beacon.tower" },
            result: "win",
          },
        ],
      },
    ],
  };
}
it.each([false, true])("refuses only the player who passed the key (turns %s)", async (turns) => {
  const world = await living((policy) =>
    declare(
      policy,
      turns,
      acts.map((when) => ({ when, piece: "key", refusal: `Key required for ${when.kind}.` })),
    ),
  );
  for (const who of ["ada", "bo"] as const) expect((await world.join(who)).code).toBeUndefined();
  const send = (type: string, payload: object) => world.act("ada", type, payload);
  const listen = { action: { kind: "listen" } };
  const pass = { action: { kind: "pass", pieceId: "key", personId: PLAYERS.bo } };
  for (const [type, payload] of [
    ["visitor.commons", { action: { kind: "game-start", game: "climb" } }],
    ["visitor.sense", listen],
    ["visitor.mobility", { action: { kind: "pickup", objectId } }],
    ["visitor.commons", pass],
  ] as const)
    expect((await send(type, payload)).code).toBeUndefined();
  const use = { use: "strike", toolId: objectId, targetId };
  const before = world.state();
  const clock = createTimelineClockPolicy(
    {
      epoch: world.now(),
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
      time: "play",
    },
    world.now(),
    0n,
  );
  for (const [kind, type, payload] of [
    ["pickup", "visitor.mobility", { action: acts[0] }],
    ["drop", "visitor.mobility", { action: acts[1] }],
    ["put", "visitor.mobility", { action: { kind: "placeInContainer", objectId, containerId } }],
    // A plain swing defaults to fair, while a good claim reaches the underlying use requirement.
    ["skill", "visitor.use", use],
    ["moved", "visitor.move", { exit: "north" }],
    ["sensed", "visitor.sense", listen],
    [
      "skill",
      "visitor.try",
      { gameId: "game-1", type: "visitor.use", action: use, result: "poor" },
    ],
    ["use", "visitor.try", { gameId: "game-1", type: "visitor.use", action: use, result: "good" }],
  ] as const) {
    const answer = await world.act("ada", type, payload, clock);
    expect(answer.refusal).toMatchObject({
      code: "needs-piece",
      reason: `Key required for ${kind}.`,
    });
    expect(answer.events).toEqual([]);
    expect(answer.append.perceptions).toBeUndefined();
    expect(answer.clock).toBeUndefined();
    expect(world.state()).toEqual(before);
  }
});
it("rejects unknown needs at the pack boundary", async () => {
  for (const [piece, when, field] of [
    ["absent", acts[0], "piece"],
    ["key", { kind: "moved", spaceId: "absent" }, "when.spaceId"],
    ["key", { kind: "put", objectId, containerId: "absent" }, "when.containerId"],
    ["key", { kind: "put", objectId, containerId: targetId }, "when.containerId"],
    ["key", { kind: "pickup", objectId: targetId }, "when.objectId"],
    ["key", { kind: "skill", test: "absent", result: "poor" }, "when.test"],
    ["key", { kind: "sensed", sense: "absent" }, "when.sense"],
    ["key", { kind: "use", use: "open", targetId }, "when.use"],
    ["key", { kind: "absent" }, "when.kind"],
  ] as const)
    await expect(
      living((policy) => declare(policy, false, [{ when, piece, refusal: "No." }])),
    ).rejects.toThrow(`needs[0].${field}`);
});

it("refuses a crossing before the player departs for another place", async () => {
  const spaceId = "beacon.gallery";
  const world = await living((policy) =>
    declare(policy, false, [
      { when: { kind: "moved", spaceId }, piece: "key", refusal: "Show your key." },
    ]),
  );
  world.separate(spaceId);
  for (const who of ["ada", "bo"] as const) expect((await world.join(who)).code).toBeUndefined();
  for (const action of [
    { kind: "game-start", game: "climb" },
    { kind: "pass", pieceId: "key", personId: PLAYERS.bo },
  ])
    expect((await world.act("ada", "visitor.commons", { action })).code).toBeUndefined();
  const before = world.state();
  const answer = await world.act("ada", "visitor.move", { exit: "north" });
  expect(answer.refusal).toMatchObject({ code: "needs-piece", reason: "Show your key." });
  expect(answer.events).toEqual([]);
  expect(answer.append.perceptions).toBeUndefined();
  expect(world.state()).toEqual(before);
});
