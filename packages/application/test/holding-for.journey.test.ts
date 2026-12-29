// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Only the asked player can take custody, either party can end it and a departure or loss sets it down. Each act replays.
import { expect, it } from "vitest";
import { living, PLAYERS, type Player } from "./living-lighthouse.js";

const objectId = "beacon.hammer";
async function hall(forbid = false, separate = false) {
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      playerNeeds: {},
      mobility: {
        ...policy.mobility!,
        bindings: [
          ...policy.mobility!.bindings,
          ...(forbid
            ? [
                {
                  policyId: "gallery",
                  policyVersion: "1",
                  scopeType: "space",
                  scopeId: "beacon.gallery",
                  rules: { give: "deny" },
                },
              ]
            : []),
        ],
      },
      spaces: policy.spaces.map(({ denyEntry: _, ...space }) => space),
      entities: policy.entities.map((item) =>
        item.id === "beacon.master" || item.id === "beacon.pilot"
          ? { ...item, manner: { heeds: ["hold"] } }
          : item,
      ),
    }),
    [],
    {},
    undefined,
    undefined,
    true,
  );
  if (separate) world.separate("beacon.gallery");
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const move = (who: Player, kind: string, extra = {}) =>
    world.act(who, "visitor.mobility", { action: { kind, objectId, ...extra } });
  const act = (who: Player, action: object) => world.act(who, "visitor.commons", { action });
  const ask = async (personId: string = PLAYERS.bo) => {
    const result = await act("ada", { kind: "ask-hold", objectId, personId });
    expect(result.refusal).toBeUndefined();
    return world.state().holdsFor![0]!.id;
  };
  const answer = (who: Player, kind: string, holdId: string) => act(who, { kind, holdId });
  expect((await move("ada", "pickup")).refusal).toBeUndefined();
  const holder = () => world.thing(objectId)?.heldBy;
  return { world, ask, answer, move, holder };
}

it("keeps consent specific to the request, protects the thing and returns it to its asker", async () => {
  const { world, ask, answer, move, holder } = await hall();
  const axe = "beacon.axe-01";
  expect((await move("cal", "pickup", { objectId: axe })).refusal).toBeUndefined();
  const first = await ask();
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect((await answer("cal", "accept-hold", first)).code).toBe("unavailable");
  await answer("bo", "decline-hold", first);
  expect(world.state().holdsFor).toBeUndefined();
  const id = await ask();
  expect((await answer("bo", "accept-hold", first)).code).toBe("unavailable");
  expect((await answer("bo", "accept-hold", id)).refusal).toBeUndefined();
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.bo });
  expect(
    (await move("bo", "give", { recipient: { kind: "persona", personaId: PLAYERS.cal } })).code,
  ).toBe("unavailable");
  const trade = () =>
    world.act("bo", "visitor.commons", {
      action: { kind: "trade-offer", give: objectId, want: axe, to: PLAYERS.cal },
    });
  expect((await trade()).refusal?.reason).toContain("End the holding first");
  expect(world.state().trades).toEqual([]);
  expect((await answer("cal", "end-hold", id)).code).toBe("unavailable");
  await answer("bo", "end-hold", id);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect(world.state().holdsFor).toBeUndefined();
  const resident = await ask("beacon.master");
  expect(holder()).toEqual({ kind: "character", objectId: "beacon.master" });
  await answer("ada", "end-hold", resident);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
});

it("keeps a player holding for a friend from taking the thing into another place", async () => {
  const { world, ask, answer, holder } = await hall(false, true);
  const id = await ask();
  await answer("bo", "accept-hold", id);
  const cross = () => world.act("bo", "visitor.move", { exit: "north" });
  expect((await cross()).refusal?.reason).toBe(
    "That way leads out of this place. End the holding before taking the thing to another place.",
  );
  expect(world.body("bo")?.spaceId).toBe("beacon.hall");
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.bo });
  await answer("ada", "end-hold", id);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect((await cross()).refusal).toBeUndefined();
  expect(world.body("bo")?.spaceId).toBeNull();
});

it.each(["remote", "helper moved", "leave", "drop", "holder leaves"])(
  "sets down where the helper is on %s",
  async (end) => {
    const { world, ask, answer, move, holder } = await hall();
    const id = await ask();
    await answer("bo", "accept-hold", id);
    expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.bo });
    if (end === "remote" || end === "helper moved") {
      const walker = end === "remote" ? "ada" : "bo";
      await world.act(walker, "visitor.move", { exit: "north" });
      expect(world.body(walker)?.spaceId).toBe("beacon.gallery");
      expect(world.state().holdsFor?.[0]?.agreed).toBe(true);
      await answer("ada", "end-hold", id);
    } else if (end === "drop") await move("bo", "drop");
    else await world.act(end === "leave" ? "ada" : "bo", "visitor.leave", {});
    expect(world.state().holdsFor).toBeUndefined();
    expect(holder()).toBeUndefined();
    expect(world.thing(objectId)?.spaceId).toBe(
      end === "helper moved" ? "beacon.gallery" : "beacon.hall",
    );
  },
);

it("sets the thing down on entering a room where handoffs are forbidden", async () => {
  const { world, ask, answer, holder } = await hall(true);
  const id = await ask();
  await answer("bo", "accept-hold", id);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.bo });
  expect((await world.act("bo", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  expect(world.thing(objectId)?.spaceId).toBe("beacon.gallery");
  expect(holder()).toBeUndefined();
  expect(world.state().holdsFor).toBeUndefined();
});

it("defers the keeper's scheduled choice until release", async () => {
  const { world, ask, answer, holder } = await hall();
  const keeper = "beacon.master";
  const id = await ask(keeper);
  const advance = async () => {
    // The keeper has a decision due now. Dispatch it without advancing the clock.
    const targetTime = world.state().simulationTime;
    const step = await world.act("ada", "world.advance", {
      targetTime,
      maxInputs: 64,
      maxEvents: 1024,
    });
    expect(step.refusal).toBeUndefined();
    return step.append.state?.schedules.find((s) => s.tieBreakKey === keeper)?.dueAt;
  };
  expect(await advance()).toBe(world.now() + world.decisionIntervalMs);
  expect(world.thing(keeper)?.selectedAction).toBeUndefined();
  expect(holder()).toEqual({ kind: "character", objectId: keeper });
  await answer("ada", "end-hold", id);
  await advance();
  expect(world.thing(keeper)?.selectedAction).toEqual({
    kind: "seek-food",
    targetObjectId: "beacon.larder",
  });
});

it("lets a resident resume walking only after returning the thing", async () => {
  const { world, ask, answer, holder } = await hall();
  await world.act("ada", "visitor.move", { exit: "north" });
  const id = await ask("beacon.pilot");
  expect(holder()).toEqual({ kind: "character", objectId: "beacon.pilot" });
  const walk = () =>
    world.act("beacon.pilot", "character.go", {
      toSpaceId: "beacon.hall",
      reason: "Meet the keeper.",
    });
  expect((await walk()).code).toBe("precondition-failed");
  await answer("ada", "end-hold", id);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect((await walk()).types).toContain("character.arrived");
});

it("sets the thing down when a resident rule orders release", async () => {
  const { world, ask, holder } = await hall();
  await world.act("ada", "visitor.move", { exit: "north" });
  await ask("beacon.pilot");
  expect((await world.act("beacon.pilot", "character.let-go", {})).types).toEqual([
    "resident.dropped",
  ]);
  expect(world.state().holdsFor).toBeUndefined();
  expect(holder()).toBeUndefined();
  expect(world.thing(objectId)?.spaceId).toBe("beacon.gallery");
});

it("protects a serving until the holding ends", async () => {
  const { world, ask, answer } = await hall();
  world.set((s) => ({
    ...s,
    entities: s.entities.map((e) =>
      e.objectId === objectId ? { ...e, resource: { kind: "food", quantity: 2 } } : e,
    ),
    visitors: s.visitors!.map((b) => ({ ...b, needs: { ...b.needs!, hunger: 5000 } })),
  }));
  const id = await ask();
  await answer("bo", "accept-hold", id);
  const eat = (who: Player) =>
    world.act(who, "visitor.care", { action: { kind: "eat", objectId } });
  expect((await eat("bo")).refusal?.reason).toContain("End the holding first");
  expect(world.thing(objectId)?.resource?.quantity).toBe(2);
  await answer("bo", "end-hold", id);
  expect((await eat("ada")).refusal).toBeUndefined();
  expect(world.thing(objectId)?.resource?.quantity).toBe(1);
});
