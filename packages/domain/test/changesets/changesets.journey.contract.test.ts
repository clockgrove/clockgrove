// Issue 531: the WorldChangeset contract, through the domain's public validator, against pinned goldens.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { CHANGESET_FIELDS } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  type AuthoredComponentChange,
  applyAuthoredComponent,
  applyAuthoredMove,
  canonicalSerialize,
  createWorldState,
  decodeAuthoredMove,
  summarizePreviewIntent,
  validateWorldChangeset,
  validateWorldState,
} from "../../src/index.js";
import * as f from "./fixtures.js";

const render = (value: unknown) =>
  `${JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v), 2)}\n`;

const codes = (value: unknown) => {
  const result = validateWorldChangeset(value, f.input);
  return result.status === "refused" ? result.refusals.map((r) => [r.code, r.path]) : result.status;
};

function allFrozen(value: unknown, path = "result"): string[] {
  if (typeof value !== "object" || value === null) return [];
  return [
    ...(Object.isFrozen(value) ? [] : [path]),
    ...Object.keys(value).flatMap((k) =>
      allFrozen((value as Record<string, unknown>)[k], `${path}.${k}`),
    ),
  ];
}

function golden(name: string, value: unknown): void {
  const file = new URL(`../goldens/changesets/${name}.json`, import.meta.url);
  if (process.env["UPDATE_GOLDENS"] === "1") writeFileSync(file, render(value));
  expect(render(value)).toBe(readFileSync(file, "utf8"));
}

describe("WorldChangeset v1", () => {
  it.each([
    ["add-pond", f.addPond, "applicable"],
    ["street-safety", f.streetSafety, "applicable"],
    ["move-occupied-den", f.moveOccupiedDen, "refused"],
    ["move-den-carrying", f.moveDenCarrying, "applicable"],
    ["successor-unanswered", f.successorUnanswered, "needs_answers"],
    ["successor-answered", f.successorAnswered, "applicable"],
    ["mutual-rules", f.mutualRules, "refused"],
  ])("%s validates as pinned", (name, changeset, status) => {
    const result = validateWorldChangeset(changeset, f.input);
    expect(result.status).toBe(status);
    expect(allFrozen(result)).toEqual([]);
    golden(name, result);
  });

  it("preserves or evicts the original den occupant according to the explicit move choice", () => {
    const original = f.moveDenCarrying.operations[0]!;
    const apply = (occupancy: "carry" | "evict" | null) =>
      applyAuthoredMove(f.world, decodeAuthoredMove({ ...original, schemaVersion: 1, occupancy }));
    expect(() => apply(null)).toThrow(expect.objectContaining({ path: "payload.occupancy" }));
    const where = (entities: typeof f.world.entities, id: string) =>
      entities.find((entity) => entity.objectId === id);
    const carried = createWorldState({ ...f.world, entities: apply("carry") });
    expect(where(carried.entities, "fox-1")).toMatchObject({
      locationId: "den-1",
      spaceId: "hollow",
      pose: { coordinates: [0n, 100n] },
    });
    const evicted = createWorldState({ ...f.world, entities: apply("evict") });
    expect(where(evicted.entities, "den-1")?.spaceId).toBe("hollow");
    expect(where(evicted.entities, "fox-1")).toMatchObject({
      spaceId: "meadow",
      pose: { coordinates: [0n, 0n] },
    });
    expect(where(evicted.entities, "fox-1")).not.toHaveProperty("locationId");
    expect(where(f.world.entities, "fox-1")?.locationId).toBe("den-1");
  });

  it("resolves an existing retained asset binding at the original world cut", () => {
    const world = createWorldState({
      ...f.world,
      assetBindings: [
        { bindingId: "pond-picture", subjectId: "den-1", assetId: "asset.pond-still" },
      ],
    });
    const value = {
      ...f.moveDenCarrying,
      requiredGrants: [{ grant: "world.author.assets" }],
      operations: [
        { opId: "unbind", action: "remove", target: "asset-binding", id: { id: "pond-picture" } },
      ],
    };
    expect(validateWorldChangeset(value, { ...f.input, world }).status).toBe("applicable");
    expect(validateWorldChangeset(value, f.input).status).toBe("refused");
  });

  it("labels the pond operations as intended and its predicted drink as a hypothesis", () => {
    const validated = validateWorldChangeset(f.addPond, f.input);
    if (validated.status !== "applicable") throw new Error("expected applicable pond");
    const report = summarizePreviewIntent(validated.changeset, validated.changesetHash);
    expect(report.intended).toEqual({
      label: "intended",
      changesetId: "cs.add-pond",
      changesetHash: validated.changesetHash,
      summary: "Add a small pond to the meadow.",
      operations: [
        { opId: "op-2", action: "create", target: "entity", subject: { id: "pond-1" } },
        { opId: "op-1", action: "create", target: "space", subject: { id: "pond-area" } },
        {
          opId: "op-3",
          action: "create",
          target: "asset-binding",
          subject: { id: "binding.pond" },
        },
        { opId: "op-4", action: "seed", target: "resource", subject: { id: "pond-1" } },
      ],
    });
    expect(report.hypotheses).toEqual({
      label: "hypothesis",
      source: f.addPond.source,
      assumptions: f.addPond.assumptions,
      expectedEffects: [
        { id: "e1", summary: "Animals can drink at the pond.", operationIds: ["op-4"] },
      ],
      risks: f.addPond.risks,
    });
  });

  it("refuses each forbidden field, prompt rule, credential and stale base at its path", () => {
    const result = validateWorldChangeset(f.hostile, f.input);
    expect(result.status === "refused" && result.refusals.map((r) => [r.code, r.path])).toEqual([
      ["credential", "changeset.operations[2].apiKey"],
      ["unknown_field", "changeset.extra"],
      ["prompt_rule", "changeset.operations[0].rule"],
      ["unknown_field", "changeset.operations[1].value.sql"],
      ["base_mismatch", "changeset.base.heads"],
    ]);
  });

  it("refuses more than 256 operations and more than 256 KiB", () => {
    const op = f.moveDenCarrying.operations[0]!;
    const many = { ...f.moveDenCarrying, operations: Array.from({ length: 257 }, () => op) };
    const value = "x".repeat(256 * 1024);
    const bigger = {
      ...f.addPond,
      operations: [...f.addPond.operations, { ...f.hostile.operations[1], opId: "op-5", value }],
    };
    expect(validateWorldChangeset(many, f.input)).toMatchObject({
      refusals: [{ code: "too_many_operations", path: "changeset.operations" }],
    });
    expect(validateWorldChangeset(bigger, f.input)).toMatchObject({
      refusals: [{ code: "too_large", path: "changeset" }],
    });
  });

  it("is deterministic: same bytes twice and for any authored operation order", () => {
    const once = validateWorldChangeset(f.addPond, f.input);
    const reordered = { ...f.addPond, operations: [...f.addPond.operations].reverse() };
    expect(canonicalSerialize(validateWorldChangeset(f.addPond, f.input))).toBe(
      canonicalSerialize(once),
    );
    expect(canonicalSerialize(validateWorldChangeset(reordered, f.input))).toBe(
      canonicalSerialize(once),
    );
    // The hash is SHA-256 of the normalized form, checked with an independent SHA-256.
    if (once.status !== "applicable") throw new Error("expected applicable");
    const bytes = canonicalSerialize({ schemaVersion: 1, changeset: once.changeset });
    expect(once.changesetHash).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
  });

  it("refuses a free-text answer and validating against a moved head gives base_mismatch", () => {
    const freeText = {
      ...f.successorAnswered,
      questions: [{ ...f.successorAnswered.questions[0]!, answer: "only future deaths" }],
    };
    expect(validateWorldChangeset(freeText, f.input)).toMatchObject({
      refusals: [{ code: "question_free_text", path: "changeset.questions[0].answer" }],
    });
    const moved = {
      ...f.input,
      heads: [
        { partitionId: "partition-a", revision: 41n },
        { partitionId: "partition-b", revision: 8n },
      ],
    };
    expect(validateWorldChangeset(f.successorAnswered, moved)).toMatchObject({
      refusals: [{ code: "base_mismatch", path: "changeset.base.heads" }],
    });
  });

  it("validates against a base the domain itself accepts", () => {
    expect(() => validateWorldState(f.world)).not.toThrow();
    expect([...CHANGESET_FIELDS].sort()).toEqual(Object.keys(f.addPond).sort());
  });

  const one = (op: Record<string, unknown>) => ({
    ...f.moveOccupiedDen,
    operations: [{ opId: "op-1", ...op }],
  });

  it("relocates an entity only through move: update, remove and create need occupancy too", () => {
    const den = {
      action: "update",
      target: "entity",
      id: { id: "den-1" },
      archetypeId: "pack.den@1",
    };
    expect(codes(one({ ...den, spaceId: { id: "hollow" }, locationId: null }))).toEqual([
      ["placement_by_update", "changeset.operations[0].spaceId"],
    ]);
    const elder = { ...den, id: { id: "elder-1" }, archetypeId: "pack.fox@1" };
    expect(
      codes(
        one({
          ...elder,
          spaceId: { id: "meadow" },
          locationId: { id: "den-1" },
        }),
      ),
    ).toEqual([["placement_by_update", "changeset.operations[0].locationId"]]);
    expect(codes(one({ action: "remove", target: "entity", id: { id: "den-1" } }))).toEqual([
      ["still_referenced", "changeset.operations[0].id"],
    ]);
    expect(
      codes(
        one({
          action: "create",
          target: "entity",
          id: "fox-2",
          symbol: null,
          archetypeId: "pack.fox@1",
          spaceId: { id: "meadow" },
          locationId: { id: "den-1" },
        }),
      ),
    ).toEqual([["occupancy_required", "changeset.operations[0].locationId"]]);
  });

  it("counts occupancy the changeset itself creates", () => {
    const created = {
      ...f.moveOccupiedDen,
      operations: [
        {
          opId: "op-1",
          action: "create",
          target: "entity",
          id: "den-2",
          symbol: null,
          archetypeId: "pack.den@1",
          spaceId: { id: "meadow" },
          locationId: null,
        },
        {
          opId: "op-2",
          action: "create",
          target: "entity",
          id: "fox-2",
          symbol: null,
          archetypeId: "pack.fox@1",
          spaceId: { id: "meadow" },
          locationId: { id: "den-2" },
        },
        {
          opId: "op-3",
          action: "move",
          entityId: { id: "den-2" },
          toSpaceId: { id: "hollow" },
          toLocationId: null,
          occupancy: null,
        },
      ],
    };
    expect(codes(created)).toEqual([["occupancy_required", "changeset.operations[2].occupancy"]]);
  });

  it("refuses a reference to what the changeset removes and a removal still named", () => {
    const remove = (target: string, id: string) => ({
      opId: "op-9",
      action: "remove",
      target,
      id: { id },
    });
    const moveElder = {
      opId: "op-1",
      action: "move",
      entityId: { id: "elder-1" },
      toSpaceId: { id: "meadow" },
      toLocationId: { id: "den-1" },
      occupancy: "evict",
    };
    const fox = {
      opId: "op-2",
      action: "remove",
      target: "entity",
      id: { id: "fox-1" },
    };
    expect(
      codes({
        ...f.moveOccupiedDen,
        operations: [moveElder, fox, remove("entity", "den-1")],
      }),
    ).toEqual([["removed_reference", "changeset.operations[0].toLocationId"]]);
    expect(
      codes({
        ...f.moveOccupiedDen,
        requiredGrants: [{ grant: "world.author.spaces" }],
        operations: [remove("space", "meadow")],
      }),
    ).toEqual([["still_referenced", "changeset.operations[0].id"]]);
  });

  it("checks removed spaces against regions as the changeset's updates leave them", () => {
    const regionOf = (id: string) => f.world.spatialRegions!.find((r) => r.regionId === id)!;
    const updateMeadow = (region: unknown) => ({
      opId: "op-1",
      action: "update",
      target: "space",
      id: { id: "meadow" },
      region,
    });
    const removeSpace = (id: string) => ({
      opId: "op-2",
      action: "remove",
      target: "space",
      id: { id },
    });
    const spaces = { ...f.moveOccupiedDen, requiredGrants: [{ grant: "world.author.spaces" }] };
    // An update that adds a parent the same changeset removes leaves it dangling.
    expect(
      codes({
        ...spaces,
        operations: [
          updateMeadow({ ...regionOf("meadow"), parent: { regionId: "street", version: 1 } }),
          removeSpace("street"),
        ],
      }),
    ).toEqual([["still_referenced", "changeset.operations[1].id"]]);
    // An update that drops the parent frees it for removal.
    const parented = {
      ...f.input,
      world: {
        ...f.world,
        spatialRegions: f.world.spatialRegions!.map((r) =>
          r.regionId === "meadow" ? { ...r, parent: { regionId: "hollow", version: 1 } } : r,
        ),
      },
    } as typeof f.input;
    const status = (operations: unknown[]) =>
      validateWorldChangeset({ ...spaces, operations }, parented).status;
    expect(status([removeSpace("hollow")])).toBe("refused");
    expect(status([updateMeadow(regionOf("meadow")), removeSpace("hollow")])).toBe("applicable");
  });

  it("defines each object at most once and checks a space's parent as the changeset leaves it", () => {
    const regionOf = (id: string) => f.world.spatialRegions!.find((r) => r.regionId === id)!;
    const op = (opId: string, action: string, id: string, region?: unknown) => ({
      opId,
      action,
      target: "space",
      ...(action === "create" ? { id, symbol: null } : { id: { id } }),
      ...(region === undefined ? {} : { region }),
    });
    const spaces = (operations: unknown[]) =>
      codes({
        ...f.moveOccupiedDen,
        requiredGrants: [{ grant: "world.author.spaces" }],
        operations,
      });
    const parent = (regionId: string) => ({ regionId, version: 1 });
    const underStreet = { ...regionOf("meadow"), parent: parent("street") };
    // A second update, or an update or remove of what the changeset creates, is refused.
    expect(
      spaces([
        op("op-1", "update", "meadow", underStreet),
        op("op-2", "update", "meadow", regionOf("meadow")),
        op("op-3", "remove", "street"),
      ]),
    ).toEqual([
      ["duplicate_id", "changeset.operations[1].id"],
      ["still_referenced", "changeset.operations[2].id"],
    ]);
    const pondRegion = { ...regionOf("hollow"), regionId: "newspace" };
    expect(
      spaces([
        op("op-1", "create", "newspace", { ...pondRegion, parent: parent("street") }),
        op("op-2", "update", "newspace", pondRegion),
      ]),
    ).toEqual([["duplicate_id", "changeset.operations[1].id"]]);
    // A parent must be a region the changeset leaves, at its version, and never close a cycle.
    expect(
      spaces([op("op-1", "update", "meadow", { ...underStreet, parent: parent("nowhere") })]),
    ).toEqual([["unknown_reference", "changeset.operations[0].region.parent.regionId"]]);
    expect(
      spaces([
        op("op-1", "update", "meadow", {
          ...underStreet,
          parent: { regionId: "street", version: 2 },
        }),
      ]),
    ).toEqual([["unknown_reference", "changeset.operations[0].region.parent.version"]]);
    expect(
      spaces([op("op-1", "update", "meadow", { ...underStreet, parent: parent("meadow") })]),
    ).toEqual([["invalid_region", "changeset.operations[0].region.parent"]]);
    expect(
      spaces([
        op("op-1", "update", "meadow", underStreet),
        op("op-2", "update", "street", { ...regionOf("street"), parent: parent("meadow") }),
      ]),
    ).toEqual([
      ["invalid_region", "changeset.operations[0].region.parent"],
      ["invalid_region", "changeset.operations[1].region.parent"],
    ]);
    expect(spaces([op("op-1", "update", "meadow", underStreet)])).toBe("applicable");
  });

  it("checks removed spaces against base portals as the changeset leaves them", () => {
    const elder = f.world.entities.find((e) => e.objectId === "elder-1")!;
    const gate = {
      ...elder,
      objectId: "gate-1",
      portal: {
        status: "open",
        endpoints: [
          { kind: "region", regionId: "street" },
          { kind: "region", regionId: "hollow" },
        ],
      },
    };
    const withGate = {
      ...f.input,
      world: createWorldState({ ...f.world, entities: [...f.world.entities, gate] } as never),
    } as typeof f.input;
    const validate = (operations: unknown[]) => {
      const result = validateWorldChangeset(
        { ...f.moveOccupiedDen, requiredGrants: [{ grant: "world.author.spaces" }], operations },
        withGate,
      );
      return result.status === "refused"
        ? result.refusals.map((r) => [r.code, r.path, r.message])
        : result.status;
    };
    const removeHollow = { opId: "op-2", action: "remove", target: "space", id: { id: "hollow" } };
    expect(validate([removeHollow])).toEqual([
      ["still_referenced", "changeset.operations[0].id", "gate-1 still name it"],
    ]);
    const portal = (action: string) => ({
      opId: "op-1",
      action,
      target: "portal",
      id: { id: "gate-1" },
      ...(action === "update"
        ? { fromSpaceId: { id: "street" }, toSpaceId: { id: "meadow" } }
        : {}),
    });
    expect(validate([portal("update"), removeHollow])).toBe("applicable");
    expect(validate([portal("remove"), removeHollow])).toBe("applicable");
  });

  it("refuses credential keys in any spelling outside a component value", () => {
    const op = { ...f.hostile.operations[1], opId: "op-5", value: { level: 1 } };
    expect(
      codes({
        ...f.addPond,
        operations: [
          ...f.addPond.operations,
          { ...op, accessToken: "a", private_key: "b", Authorization: "c" },
        ],
      }),
    ).toEqual([
      ["credential", "changeset.operations[4].Authorization"],
      ["credential", "changeset.operations[4].accessToken"],
      ["credential", "changeset.operations[4].private_key"],
    ]);
  });

  it("checks a component value against its registered schema, not by key name", () => {
    const component = (value: unknown, componentType = "pack.keypad") =>
      codes({
        ...f.addPond,
        operations: [
          ...f.addPond.operations,
          { ...f.hostile.operations[1], opId: "op-5", componentType, value },
        ],
      });
    // Built from pairs: the repository's secret scan reads `password: "…"` literals as secrets.
    for (const [field, data] of [
      ["code", "4712"],
      ["password", "xyzzy"],
      ["secret", "the fork is under the stair"],
      ["prizeToken", 3],
    ] as const)
      expect(component({ [field]: data })).toBe("applicable");
    const at = "changeset.operations[4]";
    expect(component({ code: "4712", colour: "red" })).toEqual([
      ["unknown_field", `${at}.value.colour`],
    ]);
    expect(component({ prizeToken: "three" })).toEqual([
      ["invalid_type", `${at}.value.prizeToken`],
    ]);
    expect(component({ level: 1, sql: "DROP TABLE world_events" }, "pack.water")).toEqual([
      ["unknown_field", `${at}.value.sql`],
    ]);
    expect(component({ level: 3, password: "abc" }, "pack.gauge")).toEqual([
      ["unknown_field", `${at}.value.password`],
    ]);
    expect(component({ ends: [{ kind: "anchor", anchorId: 3 }] }, "pack.door")).toEqual([
      ["invalid_type", `${at}.value.ends[0].anchorId`],
    ]);
    expect(component({}, "pack.lamp")).toEqual([["unknown_component_type", `${at}.componentType`]]);
    const [first, ...rest] = f.addPond.operations;
    expect(
      codes({
        ...f.addPond,
        code: "4712",
        query: "SELECT 1",
        passwd: "xyzzy",
        operations: [{ ...first, script: "x", sessionToken: "t" }, ...rest],
        "operations[0]": {
          target: "component",
          action: "create",
          value: { sql: "x", apiKey: "k" },
        },
      }),
    ).toEqual([
      ["forbidden_content", "changeset.code"],
      ["forbidden_content", "changeset.operations[0].script"],
      ["credential", "changeset.operations[0].sessionToken"],
      ["credential", "changeset.operations[0].value.apiKey"],
      ["forbidden_content", "changeset.operations[0].value.sql"],
      ["credential", "changeset.passwd"],
      ["forbidden_content", "changeset.query"],
      ["unknown_field", "changeset.operations[0]"],
    ]);
  });

  it("bounds input nesting with a typed refusal at any depth", () => {
    for (const depth of [3_000, 20_000]) {
      let deep: unknown = 1;
      for (let i = 0; i < depth; i += 1) deep = [deep];
      const result = codes({ ...f.addPond, extra: deep });
      expect(result).toHaveLength(1);
      expect((result as string[][])[0]![0]).toBe("out_of_range");
    }
  });

  it("reports a non-canonical number at the bracket path", () => {
    const seeded = f.addPond.operations.map((op) =>
      op.action === "seed" ? { ...op, quantity: 1.5 } : op,
    );
    expect(codes({ ...f.addPond, operations: seeded })).toEqual([
      ["invalid_type", "changeset.operations[0].quantity"],
    ]);
  });

  it("keeps a __proto__ key in a component value as a key", () => {
    const value = JSON.parse('{"level": 3, "__proto__": {"x": 1}}') as unknown;
    const result = validateWorldChangeset(
      {
        ...f.addPond,
        requiredGrants: [...f.addPond.requiredGrants],
        operations: [
          ...f.addPond.operations,
          { ...f.hostile.operations[1], opId: "op-5", componentType: "pack.notes", value },
        ],
      },
      f.input,
    );
    expect(result.status).toBe("applicable");
    if (result.status === "refused") return;
    const op = result.changeset.operations.find((o) => o.opId === "op-5") as {
      value: object;
    };
    expect(Object.getPrototypeOf(op.value)).toBe(Object.prototype);
    expect(Object.keys(op.value)).toEqual(["__proto__", "level"]);
  });
});

it("preserves stock and the material container graph when a component is edited", () => {
  const parent = f.world.entities.find((e) => e.objectId === "den-1")!.objectId;
  const child = f.world.entities.find((e) => e.objectId === "fox-1")!.objectId;
  const state = createWorldState({
    ...f.world,
    entities: f.world.entities.map((e) =>
      e.objectId === parent
        ? {
            ...e,
            resource: { kind: "water" as const, quantity: 4 },
            containment: { kind: "object" as const, capacity: 1 },
          }
        : e.objectId === child
          ? { ...e, containment: { kind: "object" as const, capacity: 1, containerId: parent } }
          : e,
    ),
  });
  const edit = (objectId: typeof parent, type: AuthoredComponentChange["type"], value: unknown) =>
    applyAuthoredComponent(state, {
      objectId,
      type,
      id: `${objectId}/${type}@1`,
      action: value === null ? "remove" : "update",
      version: 1,
      value,
    });
  const stock = "clockgrove.resource",
    bin = "clockgrove.containment";
  for (const value of [null, { kind: "water", quantity: 5 }, { kind: "food", quantity: 4 }]) {
    expect(() => edit(parent, stock, value)).toThrow("cannot add, discard or convert stock");
  }
  expect(() => edit(parent, bin, null)).toThrow("every current child");
  expect(() => edit(child, bin, { kind: "object", capacity: 2 })).toThrow(
    "ordinary containment command",
  );
  expect(
    edit(parent, bin, { kind: "object", capacity: 3 }).find((e) => e.objectId === parent)
      ?.containment?.capacity,
  ).toBe(3);
  expect(
    edit(child, bin, { kind: "object", capacity: 2, containerId: parent }).find(
      (e) => e.objectId === child,
    )?.containment,
  ).toEqual({ kind: "object", capacity: 2, containerId: parent });
});
