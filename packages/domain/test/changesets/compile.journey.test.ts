import { AUTHORING_COMMAND_DEFINITIONS } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  authoredSchedule,
  compileWorldChangeset,
  validateRuleDefinition,
  validateWorldChangeset,
} from "../../src/index.js";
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

it("requires an explicit unambiguous signed schedule and preserves all fields except cadence", () => {
  const template = streetSafety.operations[0]!.rule as Record<string, unknown>;
  const signed = validateRuleDefinition(
    {
      ...template,
      trigger: { kind: "schedule", everyMs: 100n, offsetMs: 25n },
    },
    input.commands,
  );
  const cadence = { everyMs: 40n, offsetMs: 5n };
  const op = {
    schemaVersion: 1,
    target: "schedule",
    opId: "tick",
    action: "update",
    id: { id: signed.id },
    ...cadence,
    commandType: signed.intents[0]!.commandType,
    commandVersion: signed.intents[0]!.commandVersion,
  };
  expect(authoredSchedule("update", op, [signed])).toEqual({
    ruleId: signed.id,
    rule: { ...signed, trigger: { kind: "schedule", ...cadence } },
  });
  expect(() => authoredSchedule("update", op, [])).toThrow("one signed schedule");
  expect(() => authoredSchedule("update", op, [signed, signed])).toThrow("one signed schedule");
  expect(() => authoredSchedule("update", { ...op, commandVersion: 2 }, [signed])).toThrow(
    "match the signed",
  );
  expect(() =>
    authoredSchedule("update", op, [signed], {
      ruleId: signed.id,
      rule: { ...signed, condition: { op: "literal", type: "boolean", value: false } },
    }),
  ).toThrow("no longer active");
  const create = { ...op, action: "create", id: "new", symbol: null };
  expect(authoredSchedule("create", create, [signed])).toEqual({
    ruleId: "new",
    rule: { ...signed, id: "new", trigger: { kind: "schedule", ...cadence } },
  });
  const clone = authoredSchedule("create", create, [signed]);
  const updateClone = { ...op, id: { id: clone.ruleId } };
  expect(authoredSchedule("update", updateClone, [signed], clone)).toEqual(clone);
  const changed = {
    ...clone,
    rule: { ...clone.rule!, condition: { op: "literal", type: "boolean", value: false } as const },
  };
  expect(() => authoredSchedule("update", updateClone, [signed], changed)).toThrow(
    "no longer active",
  );
  expect(() =>
    authoredSchedule("update", updateClone, [signed, { ...signed, id: "second-template" }], clone),
  ).toThrow("one signed schedule");
  expect(() =>
    authoredSchedule("update", updateClone, [signed], { ...clone, rule: null }),
  ).toThrow();
  expect(() => authoredSchedule("create", create, [])).toThrow("one signed schedule");
  expect(() => authoredSchedule("create", create, [signed, { ...signed, id: "other" }])).toThrow(
    "one signed schedule",
  );
  expect(() =>
    authoredSchedule("create", create, [signed], { ruleId: "new", rule: signed }),
  ).toThrow("already exists");
});
