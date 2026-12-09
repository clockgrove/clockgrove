import { AUTHORING_COMMAND_DEFINITIONS } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  applyAuthoredSpace,
  authoredSchedule,
  compileWorldChangeset,
  createWorldState,
  decodeAuthoredSpace,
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

it("applies nested space creates and removals in dependency order, preserving canonical ties and identity", () => {
  const create = (id: string, parent?: string) => ({
    action: "create",
    target: "space",
    id,
    opId: id,
    symbol: null,
    region: {
      ...input.world.spatialRegions![0]!,
      regionId: id,
      ...(parent && { parent: { regionId: parent, version: 1 } }),
    },
  });
  const spaces = [
    create("a-child", "z-parent"),
    create("b-grandchild", "a-child"),
    create("c-free"),
    create("z-parent"),
  ];
  const value = {
    ...addPond,
    expectedEffects: [],
    operations: spaces,
    requiredGrants: [{ grant: "world.author.spaces" }],
  };
  const normalized = validateWorldChangeset(value, input);
  const built = compileWorldChangeset(value, input);
  if (normalized.status !== "applicable" || built.status !== "applicable")
    throw new Error("nested spaces must compile");
  let world = input.world;
  const apply = (plan: typeof built) => {
    for (const { payload } of plan.commands) {
      if (!("target" in payload) || payload.target !== "space")
        throw new Error("expected space command");
      const change = decodeAuthoredSpace(payload.action, payload);
      world = createWorldState({ ...world, spatialRegions: applyAuthoredSpace(world, change) });
    }
  };
  apply(built);
  expect(built.changesetHash).toBe(normalized.changesetHash);
  expect(built.changeset.operations).toEqual(normalized.changeset.operations);
  expect(built.commands.map((c) => c.payload.opId)).toEqual([
    "c-free",
    "z-parent",
    "a-child",
    "b-grandchild",
  ]);
  expect(compileWorldChangeset({ ...value, operations: [...spaces].reverse() }, input)).toEqual(
    built,
  );

  const removals = spaces.map(({ id }) => ({
    action: "remove",
    target: "space",
    opId: id,
    id: { id },
  }));
  const removed = compileWorldChangeset({ ...value, operations: removals }, { ...input, world });
  if (removed.status !== "applicable") throw new Error("nested removals must compile");
  expect(removed.commands.map((c) => c.payload.opId)).toEqual([
    "b-grandchild",
    "a-child",
    "c-free",
    "z-parent",
  ]);
  apply(removed);
  expect(world.spatialRegions).toEqual(input.world.spatialRegions);
});

it("creates an entity's new location before its occupant and refuses a cyclic placement plan", () => {
  const entity = (id: string, location: string | null) => ({
    opId: id,
    action: "create",
    target: "entity",
    id,
    symbol: null,
    archetypeId: "pack.fox@1",
    spaceId: { id: "meadow" },
    locationId: location ? { id: location } : null,
  });
  const occupant = entity("a-fox", "z-den");
  const build = (host: ReturnType<typeof entity>) =>
    compileWorldChangeset(
      {
        ...addPond,
        expectedEffects: [],
        requiredGrants: [{ grant: "world.author.entities" }],
        operations: [occupant, host],
      },
      input,
    );
  const plan = build(entity("z-den", null));
  if (plan.status !== "applicable") throw new Error("expected a placement plan");
  expect(plan.commands.map(({ payload }) => payload.opId)).toEqual(["z-den", "a-fox"]);
  expect(build(entity("z-den", "a-fox"))).toMatchObject({
    status: "refused",
    refusals: [{ code: "unknown_reference" }],
  });
});
