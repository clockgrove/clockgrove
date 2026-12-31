// test-tier: 1 (30s)
// test-seconds: 1
// test-claim: Commons activity remembers completed acts, distinct days and observed roles through departure and replay.
// test-reason: Starts a world.
import { deriveEnvironmentState } from "@clockgrove/domain";

import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living, PLAYERS } from "./living-lighthouse.js";

it("keeps the visitor's activity on return and updates roles when they act", async () => {
  const roles = { [PLAYERS.ada]: ["builder"] };
  const source = await buildVisitorWorldSource();
  const path = "policies/behavior.json";
  const behavior = decodeResource(source.resources[path]!, path) as Json;
  behavior.policy.environment = {
    schemaVersion: 1,
    dayLengthMs: 200000n,
    phases: [{ name: "day", lightBand: "bright", startMs: 0n }],
  };
  source.resources[path] = encodeResource(behavior);
  source.manifest.policies.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      commons: {
        builderRoles: ["builder"],
        residentRoles: ["resident"],
        claimable: ["beacon.gallery"],
        lots: [],
        materials: [],
        recipes: [],
        settings: [
          {
            kind: "choice",
            id: "course",
            name: "Course",
            initial: "mars",
            options: [
              { id: "mars", label: "Mars" },
              { id: "venus", label: "Venus" },
            ],
          },
        ],
        quorum: 1,
        terms: [{ action: "vote", signedIn: true, days: 3, acts: { names: ["move"], count: 2 } }],
      },
    })),
    [],
    roles,
  );
  const activity = () => world.body("ada")?.activity;
  expect((await world.join("ada")).refusal).toBeUndefined();
  expect(activity()).toEqual({ roles: ["builder"], days: 0, counts: [] });
  roles[PLAYERS.ada] = ["resident"];
  const move = (exit: string) => world.act("ada", "visitor.move", { exit });
  expect((await move("north")).refusal).toBeUndefined();
  await move("south");
  await move("south");
  const first = {
    roles: ["resident"],
    days: 1,
    lastAt: 100000n,
    lastDay: 0n,
    counts: [{ act: "move", count: 2 }],
  };
  expect(activity()).toEqual(first);
  expect((await world.act("ada", "visitor.leave", {})).refusal).toBeUndefined();
  world.later(400000n);
  world.set((state) => ({
    ...state,
    environment: deriveEnvironmentState(behavior.policy.environment, state.simulationTime),
  }));
  expect((await world.join("ada")).refusal).toBeUndefined();
  expect(activity()).toEqual(first);
  expect((await move("north")).refusal).toBeUndefined();
  expect(activity()).toEqual({
    ...first,
    days: 2,
    lastAt: 500000n,
    lastDay: 2n,
    counts: [{ act: "move", count: 3 }],
  });
  const propose = () =>
    world.act("ada", "visitor.commons", {
      action: { kind: "propose", settingId: "course", optionId: "venus" },
    });
  expect((await propose()).refusal).toMatchObject({
    code: "terms",
    reason: "Be active on 1 more world day.",
  });
  world.later(200000n);
  world.set((state) => ({
    ...state,
    environment: deriveEnvironmentState(behavior.policy.environment, state.simulationTime),
  }));
  expect((await move("south")).refusal).toBeUndefined();
  roles[PLAYERS.ada] = ["resident", "world-guest"];
  expect((await propose()).refusal).toMatchObject({ code: "terms", reason: "Sign in to do this." });
  roles[PLAYERS.ada] = ["resident"];
  expect((await propose()).refusal).toBeUndefined();
  expect(world.state().commons?.settings).toEqual([{ settingId: "course", optionId: "venus" }]);
});
