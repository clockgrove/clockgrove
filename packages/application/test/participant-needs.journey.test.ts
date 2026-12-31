// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A game checks each seat's hands, excludes only the unqualified follower and stops a lift for any unqualified bearer.
import { expect, it } from "vitest";
import { living, PLAYERS } from "./living-lighthouse.js";

const actorId = "beacon.master";
const tool = "beacon.hammer";
const objectId = "beacon.chest";
const spaceId = "beacon.gallery";
const refusal = "Bring your hammer.";
const gameId = "game-1";

async function game(resident: boolean, need: "tool" | "empty" | "lesson", separate = false) {
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
      entities: policy.entities.map((entity) =>
        entity.id === actorId ? { ...entity, manner: { heeds: ["lift"] } } : entity,
      ),
      knowHow: [
        {
          id: "balance",
          name: "Balance",
          opens: [{ use: "strike", targetId: "beacon.glass" }],
          workedOutBy: { kind: "act", act: "pickup" },
        },
      ],
      games: [
        {
          id: "climb",
          name: "Climb",
          about: "Go north.",
          players: { min: resident ? 2 : 1, max: 2 },
          start: { on: "players" },
          needs: [
            {
              when: { kind: "moved", spaceId },
              refusal:
                need === "lesson"
                  ? "Learn balance."
                  : need === "empty"
                    ? "Free your hands."
                    : refusal,
              ...(need === "lesson"
                ? { skill: "balance" }
                : need === "empty"
                  ? { emptyHanded: true }
                  : { tool }),
            },
          ],
          ...(resident && {
            turns: {
              acts: ["take", "move"],
              pieces: [tool],
              leaveOnExit: false,
              characters: [
                {
                  actorId,
                  fallback: ["take", "move"],
                  moves: [
                    {
                      type: "visitor.mobility",
                      payload: { action: { kind: "pickup", objectId: tool } },
                    },
                    { type: "visitor.move", payload: { exit: "north" } },
                  ],
                },
              ],
              phases: [{ id: "turn", rule: "ordered", end: { count: 1 } }],
            },
          }),
          endings: [
            {
              id: "top",
              name: "Top",
              how: "Climb.",
              says: "Done.",
              when: { is: "player-in", space: "beacon.tower" },
              result: "win",
            },
          ],
        },
      ],
    }),
    [{ subject: objectId, fact: "size", value: "two-person", status: "confirmed" }],
  );
  if (separate) world.separate(spaceId, true);
  await world.join("ada");
  if (!resident) await world.join("bo");
  const play = async (action: object, who: "ada" | "bo" = "ada") => {
    const result = await world.act(who, "visitor.commons", { action });
    expect(result.refusal).toBeUndefined();
    return result;
  };
  async function start() {
    await play({ kind: "game-start", game: "climb" });
    if (!resident) {
      await play({ kind: "game-invite", gameId, personaId: PLAYERS.bo });
      await play({ kind: "game-join", gameId }, "bo");
    }
  }
  const take = async () =>
    expect(
      (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: tool } }))
        .refusal,
    ).toBeUndefined();
  return {
    world,
    play,
    start,
    take,
    go: () => world.act("ada", "visitor.move", { exit: "north" }),
  };
}

it("resident-hands allow a required tool and rule out empty hands", async () => {
  for (const empty of [false, true]) {
    const { world, play, start } = await game(true, empty ? "empty" : "tool");
    await start();
    await play({ kind: "game-pass", gameId });
    expect(world.thing(tool)?.heldBy).toEqual({ kind: "character", objectId: actorId });
    await play({ kind: "game-pass", gameId });
    expect(world.thing(actorId)?.spaceId).toBe(empty ? "beacon.hall" : spaceId);
  }
});

it("following across places ends privately with the missing need", async () => {
  const { world, start, take, go } = await game(false, "tool", true);
  await take();
  await start();
  const order = await world.act("bo", "visitor.stand", {
    instruction: { kind: "follow", personaId: PLAYERS.ada },
  });
  expect(order.refusal).toBeUndefined();
  const result = await go();
  expect(result.refusal).toBeUndefined();
  expect(world.body("ada")?.spaceId).toBeNull();
  expect(world.body("bo")?.spaceId).toBe("beacon.hall");
  const ending = result.events.find((e) => e.type === "visitor.standing");
  expect(ending).toMatchObject({
    attribution: { personaId: PLAYERS.bo },
    payload: { ended: refusal, cause: order.events[0]!.eventId },
  });
  expect(result.append.privateResponses).toContain(ending!.eventId);
});

it("bearers including residents must each meet the room requirement", async () => {
  for (const resident of [false, true]) {
    const { world, start, take, play, go } = await game(resident, "lesson");
    await take();
    expect(
      (await world.act("ada", "visitor.mobility", { action: { kind: "drop", objectId: tool } }))
        .refusal,
    ).toBeUndefined();
    expect(world.body("ada")?.knowHow).toContain("balance");
    const ask = await play({ kind: "lift", objectId, personId: resident ? actorId : PLAYERS.bo });
    const raised = resident
      ? ask
      : await play({ kind: "accept", help: "lift", objectId, personId: PLAYERS.ada }, "bo");
    expect(raised.types).toContain("lift.raised");
    await start();
    const before = world.state();
    const result = await go();
    expect(result.refusal).toMatchObject({ code: "needs-piece", reason: "Learn balance." });
    expect(result.events).toEqual([]);
    expect(world.state()).toEqual(before);
  }
});
