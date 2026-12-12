import { executeWorldKernel, type WorldKernelInput } from "@clockgrove/kernel";
import { describe, expect, it } from "vitest";
import { runScenario, SCENARIO_LIMITS, seedGenesis } from "../../src/index.js";
import type { Json } from "../fixtures/lamp-hall.js";
import { advance, hall, ports, run, SECTION_EPOCH, scenario } from "./harness.js";

// The committed goldens run runScenario end to end (variants, equivalence, retry, restart, perception,
// assertions). This file keeps the published refusal codes and the defect/refusal split no golden reaches.

const refusalOf = async (input: { artifact: unknown; source: unknown; scenario: unknown }) => {
  const result = await run(input);
  if (result.ok) throw new Error("expected a refusal");
  return { code: result.error.code, path: result.error.path };
};

describe("runScenario refusals", () => {
  it("refuses malformed input with the published codes and paths", async () => {
    const { source, artifact } = await hall();
    const good = scenario() as Record<string, any>;
    const { name: _name, ...nameless } = good;
    const cases: [string, string, unknown][] = [
      ["MALFORMED_INPUT", "input", null],
      ["MISSING_FIELD", "scenario.name", nameless],
      ["UNKNOWN_FIELD", "scenario.extra", { ...good, extra: 1 }],
      ["UNSUPPORTED_SCENARIO_KIND", "scenario.kind", { ...good, kind: "other" }],
      ["UNSUPPORTED_SCENARIO_VERSION", "scenario.schemaVersion", { ...good, schemaVersion: 2 }],
      [
        "UNKNOWN_STEP_KIND",
        "scenario.steps[0].kind",
        { ...good, steps: [{ kind: "wait", key: "w" }] },
      ],
      [
        "UNCATALOGUED_COMMAND",
        "scenario.steps[0].type",
        {
          ...good,
          steps: [{ kind: "command", key: "c", type: "nope.nothing", version: 1, payload: {} }],
        },
      ],
      ["PACK_MISMATCH", "scenario.pack", { ...good, pack: { id: "other", version: "1.0.0" } }],
      [
        "SCENARIO_BOUND_EXCEEDED",
        "scenario.steps",
        {
          ...good,
          steps: Array.from({ length: SCENARIO_LIMITS.steps + 1 }, (_, index) =>
            advance(`s${index}`, SECTION_EPOCH + 1n, "fast-forward"),
          ),
        },
      ],
      ["MALFORMED_INPUT", "scenario.recording", { ...good, recording: "sampled" }],
    ];
    for (const [code, path, document] of cases) {
      const input = document === null ? null : { artifact, source, scenario: document };
      expect(await refusalOf(input as never)).toEqual({ code, path });
    }
  });

  it("refuses steps for a pack without a behaviour policy", async () => {
    const { source, artifact } = await hall({
      edit: ({ docs, manifest }) => {
        delete docs["policies/behavior.json"];
        for (const path of Object.keys(docs)) if (path.startsWith("cognition/")) delete docs[path];
        manifest.cognitiveSeeds = [];
        manifest.policies = (manifest.policies as { id: string }[]).filter(
          (entry) => entry.id !== "sec.behavior",
        );
      },
    });
    expect(await refusalOf({ artifact, source, scenario: scenario() })).toEqual({
      code: "MISSING_BEHAVIOR_POLICY",
      path: "scenario.steps",
    });
  });

  it("passes seedGenesis refusals through and rethrows defects, told apart by the defect flag", async () => {
    const { source, artifact } = await hall();
    const broken = { ...(artifact as object), contentHash: "0".repeat(64) };
    const refused = await seedGenesis({ artifact: broken, source }, ports);
    if (refused.ok) throw new Error("expected seedGenesis to refuse the broken artifact");
    expect(refused).not.toHaveProperty("defect");
    const passed = await run({ artifact: broken, source, scenario: scenario() });
    expect(passed.ok ? null : passed.error).toEqual(refused.error);

    const hostile = { ...(artifact as object) };
    Object.defineProperty(hostile, "engineCompatibility", {
      enumerable: true,
      get() {
        throw new Error("artifact getter exploded");
      },
    });
    const defect = await seedGenesis({ artifact: hostile, source }, ports);
    expect(defect.ok ? null : defect.defect).toBe(true);
    await expect(
      runScenario({ artifact: hostile, source, scenario: scenario() }, ports),
    ).rejects.toThrow("internal defect");
  });
});

it("trusted authoring stays on direct steps and retries, never actor submissions", async () => {
  const { source, artifact } = await hall({
    edit: ({ docs, manifest }) => {
      (manifest.capabilities as Json[]).push({
        id: "sec.author",
        version: 1,
        kind: "inspect",
        commands: [{ type: "world.environment.seed", version: 1 }],
      });
      (docs["actors/parent.json"] as Json).capabilities = [{ id: "sec.author", version: 1 }];
    },
  });
  const command = (key: string, via?: object) => ({
    kind: "command",
    key,
    type: "world.environment.seed",
    version: 1,
    payload: {
      schemaVersion: 1,
      opId: key,
      action: "seed",
      kind: "environment",
      field: "weather.rainIntensity",
      value: 6400,
    },
    ...(via === undefined ? {} : { via }),
  });
  const observed: {
    authorization: boolean;
    attribution: WorldKernelInput["attribution"];
    commandAttribution: Pick<WorldKernelInput["attribution"], "principalId" | "worldMembershipId">;
  }[] = [];
  const result = await runScenario(
    {
      artifact,
      source,
      scenario: scenario({
        steps: [
          command("actor", { actor: "sec.parent", capability: "sec.author@1" }),
          { kind: "retry", key: "actor-retry", of: "actor" },
          command("author"),
          { kind: "retry", key: "author-retry", of: "author" },
        ],
      }),
    },
    {
      ...ports,
      authoredBranch: { principalId: "author", worldMembershipId: "author-membership" },
      driver: () => ({
        async call(input: WorldKernelInput) {
          if (input.input.kind !== "command") throw new Error("expected direct command input");
          observed.push({
            authorization: input.branchAuthoringAuthorized ?? false,
            attribution: input.attribution,
            commandAttribution: input.input.command.attribution,
          });
          return executeWorldKernel(input);
        },
      }),
    },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(observed).toHaveLength(4);
  for (const input of observed.slice(0, 2)) {
    expect(input.authorization).toBe(false);
    expect(input.attribution.effectiveActorId).toBe("sec.parent");
    expect(input.attribution.principalId).toBeUndefined();
    expect(input.commandAttribution.principalId).toBeUndefined();
  }
  for (const input of observed.slice(2)) {
    expect(input.authorization).toBe(true);
    expect(input.attribution).toMatchObject({
      principalId: "author",
      worldMembershipId: "author-membership",
    });
    expect(input.commandAttribution).toMatchObject({
      principalId: "author",
      worldMembershipId: "author-membership",
    });
  }
  const main = result.value.bundle.runs[0];
  if (main === undefined) throw new Error("missing main run");
  expect(main.commands.map((record) => record["outcome"])).toMatchObject([
    { status: "refused", code: "invalid-input", path: "input.branchAuthoringAuthorized" },
    { status: "refused", code: "invalid-input", path: "input.branchAuthoringAuthorized" },
    { status: "accepted" },
    { status: "refused", code: "revision-conflict", path: "command.expected.partitionRevision" },
  ]);
});
