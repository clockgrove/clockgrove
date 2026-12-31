// test-tier: 0
// test-seconds: 0.1
// test-claim: Validates compiled-policy utility proposals and reuses seek and stop movement plans

import { decodeOpaqueId } from "@clockgrove/contracts";
import { characterHolder, createWorldState, reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/index.js";
import { food, shelter, utilityWorld, WITH } from "./decisions.scenario.js";
import { applyCommand, commandInput } from "./environment.scenario.js";

it("validates a policy proposal before reusing the utility movement plan", async () => {
  const world = await utilityWorld(
    WITH({
      actors: [["a-weather", null]],
      starts: [[0, 0]],
      items: [food("bin", [2000, 0]), food("basket", [0, 0])],
    }),
  );
  const evaluationId = `policy-evaluation:${"a".repeat(64)}`;
  const input = commandInput(
    world,
    "actor.policy-propose" as "world.advance",
    `policy-command:${"a".repeat(64)}`,
    { evaluationId, proposal: { kind: "seek-food", targetObjectId: "bin" } },
  );
  const actorId = world.state.entities.find((actor) => actor.actor !== undefined)!.objectId;
  if (input.input.kind !== "command") throw new Error("command expected");
  const attribution = { ...input.attribution, effectiveActorId: actorId };
  const command = {
    ...input.input.command,
    attribution: { ...input.input.command.attribution, effectiveActorId: actorId },
  };
  const attempt = { ...input, attribution, input: { kind: "command" as const, command } };
  expect(executeWorldKernel(attempt).ok).toBe(false);
  const helper = characterHolder(actorId);
  const basket = world.state.entities.find((item) => item.objectId === "basket")!;
  const holding = createWorldState({
    ...world.state,
    entities: world.state.entities.map((item) =>
      item === basket ? { ...item, heldBy: helper } : item,
    ),
    holdsFor: [
      {
        id: "hold-basket",
        objectId: basket.objectId,
        spaceId: basket.spaceId,
        asker: {
          principalId: decodeOpaqueId("pat", "PrincipalId"),
          worldMembershipId: decodeOpaqueId("member", "WorldMembershipId"),
          personaId: decodeOpaqueId("player", "WorldPersonaId"),
        },
        helper,
        agreed: true,
      },
    ],
  });
  expect(
    executeWorldKernel({
      ...attempt,
      partition: { ...attempt.partition, state: holding },
      policyProposalAuthorized: true,
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "precondition-failed", path: "input.attribution.effectiveActorId" },
  });
  const committed = applyCommand(world, { ...attempt, policyProposalAuthorized: true });
  const outcome = committed.calls[0]!.outcome;
  expect(outcome.ok && outcome.result.decisionDrafts[0]?.decision).toMatchObject({
    selectionTier: "policy",
  });
  expect(committed.events.map((event) => event.type)).toEqual([
    "routine.selected",
    "movement.started",
  ]);
  expect(
    committed.world.state.entities.find((actor) => actor.objectId === actorId)?.selectedAction,
  ).toEqual({ kind: "seek-food", targetObjectId: "bin" });
  expect(
    committed.events.reduce((state, event) => reduceWorldEvent(state, event), world.state),
  ).toEqual(committed.world.state);
  const stoppedInput = commandInput(
    committed.world,
    "actor.policy-propose" as "world.advance",
    `policy-command:${"b".repeat(64)}`,
    { evaluationId: `policy-evaluation:${"b".repeat(64)}`, proposal: { kind: "stay" } },
  );
  if (stoppedInput.input.kind !== "command") throw new Error("command expected");
  const stopped = applyCommand(committed.world, {
    ...stoppedInput,
    attribution,
    input: {
      kind: "command",
      command: { ...stoppedInput.input.command, attribution: command.attribution },
    },
    policyProposalAuthorized: true,
  });
  expect(stopped.events.map((event) => event.type)).toContain("movement.interrupted");
  expect(
    stopped.world.state.entities.find((actor) => actor.objectId === actorId)?.selectedAction,
  ).toEqual({ kind: "stay" });
});

it("brings another actor's decision forward when a policy exhausts its food", async () => {
  const start = await utilityWorld(
    WITH({
      actors: [
        ["a-weather", null],
        ["b-weather", null],
      ],
      starts: [
        [0, 0],
        [2000, 0],
      ],
      items: [food("bin", [0, 0], 2)],
    }),
  );
  const propose = (world: typeof start, actor: string, hash: string) => {
    const input = commandInput(
      world,
      "actor.policy-propose" as "world.advance",
      `policy-command:${hash.repeat(64)}`,
      {
        evaluationId: `policy-evaluation:${hash.repeat(64)}`,
        proposal: { kind: "seek-food", targetObjectId: "bin" },
      },
    );
    if (input.input.kind !== "command") throw new Error("command expected");
    const actorId = world.state.entities.find((entity) => entity.objectId === actor)!.objectId;
    return applyCommand(world, {
      ...input,
      attribution: { ...input.attribution, effectiveActorId: actorId },
      input: {
        kind: "command",
        command: {
          ...input.input.command,
          attribution: { ...input.input.command.attribution, effectiveActorId: actorId },
        },
      },
      policyProposalAuthorized: true,
    });
  };
  const walking = propose(start, "b-weather", "c");
  const due = (world: typeof start, actor: string) =>
    world.schedules.find((item) => item.payload.objectId === actor)?.dueAt;
  expect(due(walking.world, "b-weather")).toBe(1000n);
  const consumed = propose(walking.world, "a-weather", "d");
  expect(
    consumed.world.state.entities.find((entity) => entity.objectId === "bin")?.resource?.quantity,
  ).toBe(0);
  expect(due(consumed.world, "b-weather")).toBe(0n);
  expect(due(consumed.world, "a-weather")).toBe(1000n);
});

it("preserves resource consumption and need relief on existing seek-shelter arrivals", async () => {
  const original = await utilityWorld(
    WITH({
      actors: [["a-weather", null]],
      items: [shelter("den", [0, 0])],
      hungerPerInterval: 0,
    }),
  );
  const state = createWorldState({
    ...original.state,
    entities: original.state.entities.map((entity) =>
      entity.shelter === undefined
        ? {
            ...entity,
            actor: {
              ...entity.actor!,
              meters: entity.actor!.meters.map((m) =>
                m.name === "hunger" ? { ...m, value: 2000 } : m,
              ),
            },
          }
        : { ...entity, resource: { kind: "food", quantity: 4 } },
    ),
  });
  const world = { ...original, state };
  const input = commandInput(
    world,
    "actor.policy-propose" as "world.advance",
    `policy-command:${"e".repeat(64)}`,
    {
      evaluationId: `policy-evaluation:${"e".repeat(64)}`,
      proposal: { kind: "seek-shelter", targetObjectId: "den" },
    },
  );
  if (input.input.kind !== "command") throw new Error("command expected");
  const actorId = state.entities.find((entity) => entity.actor !== undefined)!.objectId;
  const result = applyCommand(world, {
    ...input,
    attribution: { ...input.attribution, effectiveActorId: actorId },
    input: {
      kind: "command",
      command: {
        ...input.input.command,
        attribution: { ...input.input.command.attribution, effectiveActorId: actorId },
      },
    },
    policyProposalAuthorized: true,
  });
  expect(
    result.events
      .filter((event) => event.type === "resource.consumed")
      .map((event) => event.payload),
  ).toEqual([{ objectId: "den", kind: "food", quantity: 2, consumerId: actorId }]);
  expect(
    result.events
      .filter((event) => event.type === "needs.relieved")
      .map((event) => {
        const { planId: _planId, ...payload } = event.payload as { planId: string };
        return payload;
      }),
  ).toEqual([
    { objectId: actorId, need: "hunger", sourceObjectId: "den", quantity: 2, value: 1000 },
  ]);
});
