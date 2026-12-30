// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.3
// test-claim: The private engine replays who taught whom and what a character promised through
//   the act route. Its hosted answers preserve the cause of each skill, turn-based rest,
//   and the engine’s shove and hush actions.
import { createPrivateGameWorld } from "@clockgrove/simulator";
import { expect, it } from "vitest";
import {
  decodePrivateGameAction,
  decodePrivateGameAnswer,
} from "../../../packages/client/src/index.js";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { privateGameDefinition } from "../local/world-pack.js";
import { playerAnswer } from "../src/private-game-view.js";
import { action } from "../src/private-games.js";

const uses: Record<string, object> = {
  "beacon.hammer": { toolUses: ["strike", "open"] },
  "beacon.desk": { targetUses: ["strike", "open"], visitorUses: ["strike", "open"] },
};

async function lighthouse() {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => ({ ...entity, ...uses[entity.id] })),
    game: {
      knowHow: [
        {
          id: "simple-locks",
          name: "picking a simple lock",
          opens: [{ use: "open", targetId: "beacon.desk" }],
          readIn: ["beacon.chest"],
        },
        {
          id: "glass-cutting",
          name: "breaking glass cleanly",
          opens: [{ use: "strike", targetId: "beacon.hammer" }],
          workedOutBy: { kind: "use", use: "strike", targetId: "beacon.desk" },
        },
      ],
      tiredness: { limit: 2 },
      visitors: { maximum: 2 },
      characters: [
        {
          id: "beacon.pilot",
          placeId: "beacon.gallery",
          persona: "The harbour pilot.",
          speech: "Short.",
          unavailable: "The Pilot nods.",
          knows: [{ knowHow: "glass-cutting", cause: "worked-out" }],
        },
      ],
    },
  }));
  const published = await privateGameDefinition(source as never);
  if (!published) throw new Error("the pack defines no private game");
  let serial = 0;
  const issuer = { issue: () => ({ gameId: "game-1", guestId: `guest-${++serial}` }) };
  return { issuer, world: createPrivateGameWorld(published.definition, issuer) };
}

type Session = ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>;

/** Each body as a client sends it, through the client's contract and the act route. */
function send(session: Session, body: Record<string, string>) {
  expect(decodePrivateGameAction(body)).toEqual(body);
  const input = action(body);
  if (!input) throw new Error(`the act route refuses ${JSON.stringify(body)}`);
  const answer = session.act(input);
  expect(answer.refusal).toBeUndefined();
  // As the route sends it: JSON, without the fields left undefined.
  return decodePrivateGameAnswer(JSON.parse(JSON.stringify(playerAnswer(answer))));
}

const lock = { id: "simple-locks", name: "picking a simple lock" };
const glass = { id: "glass-cutting", name: "breaking glass cleanly" };

it("reads, works out, teaches, learns and rests over the act route, and the hosted answer says so", async () => {
  const { issuer, world } = await lighthouse();
  const ana = world.start(issuer, { name: "Ana" });
  expect(send(ana, { kind: "read", objectId: "beacon.chest" }).knowHow).toEqual([
    { ...lock, cause: { kind: "read", thing: "beacon.chest" } },
  ]);
  expect(send(ana, { kind: "pickup", objectId: "beacon.hammer" }).tiredness).toEqual({
    level: 1,
    limit: 2,
  });
  expect(send(ana, { kind: "rest" }).tiredness).toEqual({ level: 0, limit: 2 });
  const strike = { kind: "use", toolId: "beacon.hammer", targetId: "beacon.desk", use: "strike" };
  expect(send(ana, strike).knowHow).toEqual([
    { ...lock, cause: { kind: "read", thing: "beacon.chest" } },
    {
      ...glass,
      cause: { kind: "worked-out", by: { kind: "use", use: "strike", targetId: "beacon.desk" } },
    },
  ]);
  const joined = world.join(issuer, ana, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  send(ana, { kind: "teach", knowHow: "simple-locks", to: "visitor-person-2" });
  const taught = { ...lock, cause: { kind: "taught", by: "visitor-person-1" } };
  expect(
    decodePrivateGameAnswer(JSON.parse(JSON.stringify(playerAnswer(bo.read())))).knowHow,
  ).toEqual([taught]);
  // Only the old engine records the teacher by seat and a character by its engine id.
  const resumed = world.resume(issuer, bo.snapshot().journal).visitor("guest-2")!;
  expect(resumed.read()).toEqual(bo.read());
  send(resumed, { kind: "move", exit: "north" });
  expect(
    send(resumed, { kind: "learn", knowHow: "glass-cutting", from: "beacon.pilot" }).knowHow,
  ).toEqual([taught, { ...glass, cause: { kind: "taught", by: "beacon.pilot" } }]);
});

it("shoves and hushes a character over the act route, as the look offers", async () => {
  const { issuer, world } = await lighthouse();
  const ana = world.start(issuer, { name: "Ana" });
  const offered = () =>
    ana
      .scene()
      .actions.flatMap((each) =>
        "characterId" in each && each.characterId === "beacon.pilot" ? [each.kind] : [],
      );
  expect(offered()).toEqual([]);
  send(ana, { kind: "move", exit: "north" });
  expect(offered()).toEqual(["talk", "hush", "shove"]);
  expect(send(ana, { kind: "hush", characterId: "beacon.pilot" }).speech?.[0]?.text).toBe(
    "The Pilot nods: they will keep it to themselves.",
  );
  send(ana, { kind: "shove", characterId: "beacon.pilot" });
  expect(send(ana, { kind: "hush", characterId: "beacon.pilot" }).speech?.[0]?.text).toBe(
    "The Pilot will not promise that.",
  );
  expect(world.replay(ana.snapshot().journal)).toStrictEqual(ana.snapshot());
  for (const body of [{ kind: "shove" }, { kind: "hush", characterId: "" }])
    expect(action(body)).toBeUndefined();
});

it("refuses a know-how act with a missing or extra field at the act route", () => {
  for (const body of [
    { kind: "teach", knowHow: "simple-locks" },
    { kind: "learn", knowHow: "", from: "beacon.pilot" },
    { kind: "read" },
    { kind: "rest", objectId: "beacon.chest" },
  ])
    expect(action(body)).toBeUndefined();
});
