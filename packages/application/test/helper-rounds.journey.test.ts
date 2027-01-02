// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Agreed help pauses the keeper's walk through missed deadlines and release resumes it immediately, even from another room.
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living, PLAYERS } from "./living-lighthouse.js";

const keeper = "beacon.master";
const hall = "beacon.hall";
const hammer = "beacon.hammer";
const chest = "beacon.chest";
async function rounds(denyGiving = false) {
  const source = await buildVisitorWorldSource();
  const path = "policies/clock.json";
  const clock = decodeResource(source.resources[path]!, path) as object;
  source.resources[path] = encodeResource({ ...clock, time: "play" });
  source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  source.manifest.facts = [
    { subject: chest, fact: "size", value: "two-person", status: "confirmed" },
  ];
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      carrying: true,
      spaces: policy.spaces.map((space) =>
        space.id !== hall
          ? space
          : {
              ...space,
              exits: [
                ...space.exits,
                { name: "rope", to: "beacon.gallery", way: { steady: true } },
              ],
            },
      ),
      entities: policy.entities.map((e) =>
        e.id === keeper ? { ...e, manner: { heeds: ["lift", "steady", "hold", "go"] } } : e,
      ),
      mobility: {
        ...policy.mobility!,
        bindings: policy.mobility!.bindings.map((binding) =>
          denyGiving && binding.scopeType === "world"
            ? { ...binding, rules: { ...binding.rules, give: "deny" } }
            : binding,
        ),
        archetypes: policy.mobility!.archetypes.map((a) =>
          a.id === "beacon.chest-kind" ? { ...a, mobility: "world" } : a,
        ),
      },
      residentRounds: [
        {
          actorId: keeper,
          startSpaceId: hall,
          intervalMs: 1000,
          steps: [{ kind: "go", exit: "north" }],
        },
      ],
    })),
  );
  await world.join("ada");
  return world;
}

it.each(["lift", "steady", "hold-for", "ask-hold"])(
  "resumes an overdue round as soon as %s ends",
  async (kind) => {
    const world = await rounds();
    const act = (action: object) => world.act("ada", "visitor.commons", { action });
    const advance = (targetTime: bigint) =>
      world.act("ada", "world.advance", { targetTime, maxInputs: 64, maxEvents: 1024 });
    if (kind === "hold-for" || kind === "ask-hold") {
      expect(
        (
          await world.act("ada", "visitor.mobility", {
            action: { kind: "pickup", objectId: hammer },
          })
        ).refusal,
      ).toBeUndefined();
    }
    const target =
      kind === "steady" ? { exit: "rope" } : { objectId: kind === "lift" ? chest : hammer };
    expect((await act({ kind, personId: keeper, ...target })).refusal).toBeUndefined();
    if (kind === "lift") expect(world.lifts()).toMatchObject([{ up: true, objectId: chest }]);
    await world.join("bo");
    expect(
      (
        await world.act("bo", "visitor.ask", {
          characterId: keeper,
          action: { kind: "go", exit: "north" },
        })
      ).code,
    ).toBe("declined");
    const due = world.now() + 3000n;
    const during = await advance(due);
    expect(during.types).not.toContain("resident.stepped");
    expect(world.now()).toBe(due);
    expect(world.thing(keeper)?.spaceId).toBe(hall);
    if (kind === "lift") expect(world.lifts()).toMatchObject([{ up: true, objectId: chest }]);
    if (kind === "steady")
      expect(world.state().waySupport).toMatchObject([{ agreed: true, exit: "rope" }]);
    if (kind === "hold-for" || kind === "ask-hold")
      expect(world.thing(hammer)?.heldBy).toEqual({ kind: "character", objectId: keeper });
    const release =
      kind === "ask-hold"
        ? { kind: "end-hold", holdId: world.state().holdsFor![0]!.id }
        : { kind: "let-go" };
    expect((await act(release)).refusal).toBeUndefined();
    if (kind === "hold-for" || kind === "ask-hold")
      expect(world.thing(hammer)?.heldBy).toEqual({ kind: "persona", personaId: PLAYERS.ada });
    expect((await advance(due + 1n)).types).toContain("resident.stepped");
    expect(world.thing(keeper)).toMatchObject({ spaceId: "beacon.gallery" });
  },
);

it("walks back to its round after helping a load into another room", async () => {
  const world = await rounds();
  const act = (action: object) => world.act("ada", "visitor.commons", { action });
  await act({ kind: "lift", objectId: chest, personId: keeper });
  expect((await world.act("ada", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  await act({ kind: "let-go" });
  // A hungry or thirsty keeper would see to that before going on.
  world.set(({ entities, ...state }) => ({
    ...state,
    entities: entities.map((e) =>
      e.actor
        ? {
            ...e,
            actor: {
              ...e.actor,
              meters: e.actor.meters.map((m) =>
                m.relief === "food" || m.relief === "water" ? { ...m, value: 0 } : m,
              ),
            },
          }
        : e,
    ),
  }));
  const walked = [];
  for (const wait of [1n, 1000n]) {
    const targetTime = world.now() + wait;
    await world.act("ada", "world.advance", { targetTime, maxInputs: 64, maxEvents: 1024 });
    walked.push([world.thing(keeper)?.spaceId, ...world.state().residentRounds!]);
  }
  expect(walked).toEqual([
    [hall, { actorId: keeper, index: 0, nextAt: 101000n }],
    ["beacon.gallery", { actorId: keeper, index: 0, nextAt: null }],
  ]);
});

it("keeps handoff advice without the policy identity when a helper cannot take an item", async () => {
  const world = await rounds(true);
  await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } });
  const answer = await world.act("ada", "visitor.commons", {
    action: { kind: "hold-for", objectId: hammer, personId: keeper },
  });
  expect(answer.refusal).toEqual({
    code: "policy-denied",
    path: "payload",
    reason: "Visitors cannot give objects here. Choose something you may hand over here.",
  });
});

it("ends overlapping help together and sets down an absent asker's load", async () => {
  const world = await rounds();
  await world.join("bo");
  const act = (action: object) => world.act("ada", "visitor.commons", { action });
  const hold = () => act({ kind: "hold-for", objectId: hammer, personId: keeper });
  await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } });
  expect((await hold()).types).toEqual(["visitor.commons"]);
  await act({ kind: "lift", objectId: chest, personId: PLAYERS.bo });
  await world.act("bo", "visitor.commons", {
    action: { kind: "accept", help: "lift", objectId: chest, personId: PLAYERS.ada },
  });
  expect((await act({ kind: "let-go" })).types).toEqual(["visitor.commons", "lift.set-down"]);
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect((await hold()).types).toEqual(["visitor.commons"]);
  await world.act("ada", "visitor.move", { exit: "north" });
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "character", objectId: keeper });
  expect((await world.act("ada", "visitor.leave", {})).refusal).toBeUndefined();
  expect(world.thing(hammer)?.heldBy).toBeUndefined();
  expect(world.thing(hammer)?.heldFor).toBeUndefined();
});

it("lets the returning player initiate another shared lift of a departure drop", async () => {
  const world = await rounds();
  const lift = () =>
    world.act("ada", "visitor.commons", {
      action: { kind: "lift", objectId: chest, personId: keeper },
    });
  expect((await lift()).types).toContain("lift.raised");
  expect((await world.act("ada", "visitor.leave", {})).refusal).toBeUndefined();
  expect(world.thing(chest)?.leftOnDeparture).toBe(true);
  await world.join("ada");
  const request = await world.act(keeper, "character.lift", {
    objectId: chest,
    personId: PLAYERS.ada,
  });
  expect(request.refusal).toBeDefined();
  expect(world.thing(chest)?.leftOnDeparture).toBe(true);
  expect((await lift()).types).toContain("lift.raised");
  expect(world.thing(chest)?.leftOnDeparture).toBeUndefined();
});
