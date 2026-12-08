import { AUTHORING_COMMAND_DEFINITIONS } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { compileWorldChangeset, validateWorldChangeset } from "../../src/index.js";
import { addPond, input, streetSafety, successorUnanswered } from "./fixtures.js";

it("compiles the normalized pond into author commands in apply order while preserving its identity", () => {
  const normalized = validateWorldChangeset(addPond, input);
  const plan = compileWorldChangeset(addPond, input);
  if (normalized.status !== "applicable" || plan.status !== "applicable") {
    throw new Error("pond must compile");
  }
  expect(plan.changesetHash).toBe(normalized.changesetHash);
  expect(plan.changeset).toEqual(normalized.changeset);
  expect(
    plan.commands.map(({ type, version, grant, payload }) => [type, version, grant, payload.opId]),
  ).toEqual([
    ["world.space.create", 1, "world.author.spaces", "op-1"],
    ["world.entity.create", 1, "world.author.entities", "op-2"],
    ["world.asset-binding.create", 1, "world.author.assets", "op-3"],
    ["world.resource.seed", 1, "world.author.resources", "op-4"],
  ]);
  expect(plan.commands[1]?.payload).toMatchObject({ spaceId: { id: "pond-area" } });
  expect(
    compileWorldChangeset({ ...addPond, operations: [...addPond.operations].reverse() }, input),
  ).toEqual(plan);
  expect(compileWorldChangeset(successorUnanswered, input)).not.toHaveProperty("commands");

  const op = streetSafety.operations[0]!;
  const rule = {
    ...op.rule,
    intents: [{ commandType: "world.rule.put", commandVersion: 1, payload: {} }],
  };
  expect(
    compileWorldChangeset(
      { ...streetSafety, operations: [{ ...op, rule }] },
      { ...input, commands: [...input.commands, ...AUTHORING_COMMAND_DEFINITIONS] },
    ),
  ).toMatchObject({
    status: "refused",
    refusals: [
      { code: "invalid_rule", path: "changeset.operations[0].rule.intents[0].commandType" },
    ],
  });
});
