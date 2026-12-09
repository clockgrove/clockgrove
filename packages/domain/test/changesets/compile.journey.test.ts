import { AUTHORING_COMMAND_DEFINITIONS } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  authoredSchedule,
  compileWorldChangeset,
  experimentalRuleSelection,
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

it("orders same-phase dependencies before canonical children without changing identity", () => {
  const region = input.world.spatialRegions![0]!;
  const changeset = {
    ...addPond,
    expectedEffects: [],
    requiredGrants: [{ grant: "world.author.spaces" }, { grant: "world.author.entities" }],
    operations: [
      {
        opId: "child",
        action: "create",
        target: "space",
        id: "a-child",
        symbol: null,
        region: { ...region, regionId: "a-child", parent: { regionId: "z-parent", version: 1 } },
      },
      {
        opId: "parent",
        action: "create",
        target: "space",
        id: "z-parent",
        symbol: null,
        region: { ...region, regionId: "z-parent", parent: { regionId: "meadow", version: 2 } },
      },
      {
        opId: "independent",
        action: "create",
        target: "space",
        id: "m-region",
        symbol: null,
        region: { ...region, regionId: "m-region" },
      },
      {
        opId: "occupant",
        action: "create",
        target: "entity",
        id: "a-occupant",
        symbol: null,
        archetypeId: "pack.fox@1",
        spaceId: { id: "a-child" },
        locationId: { id: "z-host" },
      },
      {
        opId: "host",
        action: "create",
        target: "entity",
        id: "z-host",
        symbol: null,
        archetypeId: "pack.den@1",
        spaceId: { id: "a-child" },
        locationId: null,
      },
      {
        opId: "update-parent",
        action: "update",
        target: "space",
        id: { id: "meadow" },
        region: { ...region, regionId: "meadow", version: 2 },
      },
      {
        opId: "move-occupant",
        action: "move",
        entityId: { id: "a-occupant" },
        toSpaceId: { id: "hollow" },
        toLocationId: { id: "z-host" },
        occupancy: "carry",
      },
      {
        opId: "move-host",
        action: "move",
        entityId: { id: "z-host" },
        toSpaceId: { id: "hollow" },
        toLocationId: null,
        occupancy: "carry",
      },
      { opId: "remove-host", action: "remove", target: "entity", id: { id: "den-1" } },
      { opId: "remove-occupant", action: "remove", target: "entity", id: { id: "fox-1" } },
    ],
  };
  const plan = compileWorldChangeset(changeset, input);
  expect(plan.status).toBe("applicable");
  if (plan.status !== "applicable") throw new Error("dependencies must compile");
  expect(plan.commands.map((command) => command.payload.opId)).toEqual([
    "independent",
    "update-parent",
    "parent",
    "child",
    "host",
    "occupant",
    "move-host",
    "move-occupant",
    "remove-occupant",
    "remove-host",
  ]);
  expect(plan.changeset.operations.map((operation) => operation.opId)).toEqual([
    "occupant",
    "host",
    "child",
    "independent",
    "parent",
    "update-parent",
    "move-occupant",
    "move-host",
    "remove-host",
    "remove-occupant",
  ]);
  expect(
    compileWorldChangeset({ ...changeset, operations: [...changeset.operations].reverse() }, input),
  ).toEqual(plan);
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
  expect(() => authoredSchedule("create", create, [])).toThrow("one signed schedule");
  expect(() => authoredSchedule("create", create, [signed, { ...signed, id: "other" }])).toThrow(
    "one signed schedule",
  );
  expect(() =>
    authoredSchedule("create", create, [signed], { ruleId: "new", rule: signed }),
  ).toThrow("already exists");
});

it("accepts one effective signed-rule update and refuses an overlapping schedule edit or removal", () => {
  const applied = compileWorldChangeset(streetSafety, input);
  if (applied.status !== "applicable") throw new Error("the declared street rule must compile");
  const rule = applied.changeset.operations[0];
  if (rule?.action !== "create" || rule.target !== "rule")
    throw new Error("expected an authored rule");
  const id = { id: rule.id };
  const update = {
    opId: rule.opId,
    action: "update",
    target: "rule",
    id,
    rule: rule.rule,
  } as const;
  expect(experimentalRuleSelection([update], rule.id)).toBe(update);
  for (const target of ["rule", "schedule"] as const)
    expect(
      experimentalRuleSelection(
        [update, { opId: "remove", action: "remove", target, id }],
        rule.id,
      ),
    ).toBeUndefined();
});
