// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Living help requests replace one another by pair, explain stale replies and check capacity before asking.
import { expect, it } from "vitest";
import { living, PERCEPTION, PLAYERS, type Player } from "./living-lighthouse.js";

const chest = "beacon.chest",
  hammer = "beacon.hammer",
  keeper = "beacon.master";
async function hall(body: object[] = [], perception: object = PERCEPTION) {
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: [
                ...room.exits,
                { name: "gate", to: "beacon.gallery", way: { steady: true } },
                { name: "wall", to: "beacon.gallery", way: { high: true } },
              ],
            }
          : room,
      ),
      entities: policy.entities.map((item) =>
        item.id === keeper ? { ...item, manner: { heeds: ["lift", "steady", "leg-up"] } } : item,
      ),
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    [
      { subject: chest, fact: "size", value: "two-person" },
      { subject: chest, fact: "mass", value: 30_000 },
      { subject: hammer, fact: "people", value: 2 },
      ...body,
    ].map((one) => ({ ...one, status: "confirmed" })),
    {},
    perception,
  );
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const act = (who: Player, action: object) => world.act(who, "visitor.commons", { action });
  const ask = (what: object, personId: string = PLAYERS.bo) => act("ada", { ...what, personId });
  const answer = (what: object, kind = "accept") =>
    act("bo", { kind, ...what, personId: PLAYERS.ada });
  return { world, act, ask, answer };
}
const steady = { kind: "steady", exit: "gate" };
const wall = { kind: "leg-up", exit: "wall" };
const lift = { kind: "lift", objectId: chest };
it("replaces only this pair's pending request and describes the replacement on a stale answer", async () => {
  const { world, ask, answer } = await hall();
  await ask(steady, PLAYERS.cal);
  await ask(steady);
  await ask(wall);
  expect((await answer({ help: "steady", exit: "gate" })).refusal).toMatchObject({
    code: "not-asked",
    reason: "They are now asking you to give a leg up at wall.",
  });
  expect((await ask(lift)).types).toEqual(["lift.asked"]);
  expect(world.state().waySupport).toMatchObject([{ helper: { personaId: PLAYERS.cal } }]);
  expect((await answer({ help: "leg-up", exit: "wall" }, "decline")).refusal?.reason).toBe(
    "They are now asking you to lift Chest.",
  );
  const previous = world.state().revision;
  expect((await ask({ ...lift, objectId: hammer })).types).toEqual(["lift.asked"]);
  expect((await answer({ help: "lift", objectId: chest })).refusal?.reason).toBe(
    "They are now asking you to lift Hammer.",
  );
  expect((await answer({ help: "lift", objectId: "pending-lift-" + previous })).code).toBe(
    "not-asked",
  );
  for (const kind of ["accept", "decline"]) {
    expect((await answer({ help: "lift", objectId: "pending-lift" }, kind)).refusal).toMatchObject({
      code: "not-asked",
      reason: "They are now asking you to lift Hammer.",
    });
  }
  expect((await ask(steady)).types).toEqual(["visitor.commons"]);
  expect(world.lifts()).toBeUndefined();
  expect((await answer({ help: "lift", objectId: hammer })).refusal?.reason).toBe(
    "They are now asking you to steady gate.",
  );
  expect((await answer({ help: "steady", exit: "gate" })).types).toEqual(["visitor.commons"]);
});
it("checks shared loads and full hands before asking and names a capable replacement", async () => {
  const { world, ask, act, answer } = await hall();
  await ask(lift);
  expect((await answer({ help: "lift", objectId: chest })).types).toContain("lift.raised");
  expect((await act("cal", { ...steady, personId: PLAYERS.bo })).refusal?.reason).toBe(
    "The helper is already carrying something with others. Try asking Keeper.",
  );
  await act("ada", { kind: "let-go" });
  await ask(wall);
  await answer({ help: "leg-up", exit: "wall" });
  expect((await ask(lift)).refusal?.reason).toBe("The helper has no hand free. Try asking Keeper.");
  expect(world.lifts()).toBeUndefined();
});
it("distinguishes a handless helper from one too weak for their share", async () => {
  for (const [fact, value, why] of [
    ["hands", 0, "has no hands to help with"],
    ["strength", "weak", "could not bear the weight of it"],
  ] as const) {
    const { world, ask } = await hall([{ subject: "beacon.keeper-kind", fact, value }]);
    expect((await ask(lift, keeper)).refusal?.reason).toBe("The helper " + why + ".");
    expect(world.lifts()).toBeUndefined();
  }
});

it("withholds a capable resident's name when the asker cannot see them", async () => {
  const { ask, answer } = await hall([], {
    ...PERCEPTION,
    policy: {
      ...PERCEPTION.policy,
      occlusions: [{ observerId: "scene:" + PLAYERS.ada, modality: "sight" }],
    },
  });
  await ask(wall);
  expect((await answer({ help: "leg-up", exit: "wall" })).types).toEqual(["visitor.commons"]);
  expect((await ask(lift)).refusal?.reason).toBe("The helper has no hand free.");
});
