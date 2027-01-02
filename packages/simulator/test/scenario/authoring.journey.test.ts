import { executeWorldKernel, type WorldKernelInput } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { runScenario } from "../../src/index.js";
import type { Json } from "../fixtures/lamp-hall.js";
import { hall, ports, scenario } from "./harness.js";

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
