import { reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/index.js";
import { food, utilityWorld, WITH } from "./decisions.scenario.js";
import { applyCommand, commandInput } from "./environment.scenario.js";

it("validates a policy proposal before reusing the utility movement plan", async () => {
  const world = await utilityWorld(
    WITH({ actors: [["a-weather", null]], starts: [[0, 0]], items: [food("bin", [2000, 0])] }),
  );
  const evaluationId = `policy-evaluation:${"a".repeat(64)}`;
  const input = commandInput(
    world,
    "actor.policy-propose" as "world.advance",
    `policy-command:${"a".repeat(64)}`,
    { evaluationId, proposal: { kind: "seek-food", targetObjectId: "bin" } },
  );
  const actorId = world.state.entities.find((actor) => actor.needs !== undefined)!.objectId;
  if (input.input.kind !== "command") throw new Error("command expected");
  const attribution = { ...input.attribution, effectiveActorId: actorId };
  const command = {
    ...input.input.command,
    attribution: { ...input.input.command.attribution, effectiveActorId: actorId },
  };
  const attempt = { ...input, attribution, input: { kind: "command" as const, command } };
  expect(executeWorldKernel(attempt).ok).toBe(false);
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
