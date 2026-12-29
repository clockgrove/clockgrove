// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A player can answer only the current unseen resident’s invitation using the actions in their look.
import { sensesOf, visitorsOf } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { living, PLAYERS } from "../../../packages/application/test/living-lighthouse.js";
import { publicVisitor } from "../src/world-commands.js";

it("answers an unseen resident by the invitation to this player", async () => {
  const { liftingLookFamily } = await import("../src/visitor-looks/families/lifting.js");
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
      spaces: policy.spaces.map((room) => ({ ...room, dark: true })),
      entities: policy.entities.map((entity) =>
        entity.id === "beacon.master" ? { ...entity, manner: { heeds: ["lift"] } } : entity,
      ),
    }),
    [
      { subject: "beacon.chest", fact: "mass", value: 20000, status: "confirmed" },
      { subject: "beacon.chest", fact: "size", value: "two-person", status: "confirmed" },
    ],
  );
  await world.join("ada");
  let previous: object | undefined;
  for (const kind of ["decline", "accept"]) {
    const asked = await world.act("beacon.master", "character.lift", {
      objectId: "beacon.chest",
      personId: PLAYERS.ada,
    });
    expect(asked.types).toEqual(["lift.asked"]);
    const state = world.state();
    const visitor = world.body("ada")!;
    const { personaId, principalId } = visitor;
    const { lifts } = liftingLookFamily.looks[0]!.show({
      view: { spaceId: visitor.spaceId! },
      visitor,
      authorization: { principalId },
      state,
      resources: { resources: [] },
      sight: {
        policy: world.policy,
        observer: { personaId, senses: sensesOf(visitorsOf(state), visitor) },
      },
      person: (id) => publicVisitor(state, id),
    });
    const request = "pending-lift-" + world.lifts()![0]!.invitations![0]!.revision;
    const actions = ["accept", "decline"].map((kind) => ({
      kind,
      help: "lift",
      personId: request,
      objectId: request,
    }));
    expect(lifts).toMatchObject([
      { state: "asked", name: "something", askedBy: { name: "Someone", id: request }, actions },
    ]);
    expect(JSON.stringify(lifts)).not.toMatch(/master|chest/i);
    const answer = (action: object) => world.act("ada", "visitor.commons", { action });
    if (previous) expect((await answer(previous)).types).toEqual([]);
    const result = await answer(lifts![0]!.actions.find((action) => action.kind === kind)!);
    expect(result.refusal).toBeUndefined();
    expect(result.types).toEqual(
      kind === "decline" ? ["lift.answered"] : ["lift.answered", "lift.raised"],
    );
    previous = actions[0];
  }
});
