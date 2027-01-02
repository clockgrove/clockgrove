// test-tier: 2
// test-seconds: 13.7
// test-claim: An authored geofence fires once on an occupied den move, and an authored portal
//   opens, transports an object, and supports endpoint edits and removal on the branch
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
  settleAuthoringRules,
  submitAuthoringBranchCommand,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/branch-authored-move.journey.postgres.test.ts";
const resident = "fixture.dependent";
const den = "fixture.den";
const warn = "fixture.authored-street-warning";
const street = "street-buffer";
const relocate = (
  entity: string,
  toSpace: string,
  location: string | null,
  occupancy: "carry" | "evict" | null,
) => ({
  opId: "move",
  action: "move",
  entityId: { id: entity },
  toSpaceId: { id: toSpace },
  toLocationId: location === null ? null : { id: location },
  occupancy,
});

it("refuses an occupied den move with a typed conflict before carrying it across a street geofence and traversing an authored gate on the branch", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE principal_id='principal-runtime'",
      );
      const ctx = await authoringFixture(owner, "den-author");
      const { scope, cut, common } = ctx;
      const live = () => authoringPhysicalState(owner, scope, cut.manifest.parentTimelineId);
      const original = await live();
      expect(
        (
          await owner.request("/v1/runtime/structural-relationships", {
            version: 1,
            ...scope,
            timelineId: cut.manifest.parentTimelineId,
          })
        ).body,
      ).toEqual({ version: 1, relationships: [] });
      const weather = { type: "world.weather.set", version: 2 };
      const catalog = {
        ...ctx.catalog,
        commands: [weather],
        commandEffects: [
          {
            ...weather,
            emits: [{ eventType: "weather.changed", eventVersion: 2 }],
            moves: false,
            quantities: [],
          },
        ],
      };
      await withClient(owner.fixture.environment, async (runtime) => {
        const branches = authoringBranches(runtime);
        const apply = (id: string, grants: string[], operations: unknown[]) =>
          applyBranchChangeset(
            runtime,
            branches,
            fixtureForkAuthor(owner, id),
            scope,
            {
              ...common,
              changesetId: id,
              intentSummary: id,
              requiredGrants: grants.map((name) => ({ grant: `world.author.${name}` })),
              operations,
            },
            catalog,
          );
        expect(
          await apply(
            "occupy-den",
            ["entities"],
            [relocate(resident, "fixture.neighborhood", den, "carry")],
          ),
        ).toMatchObject({ status: "ready" });
        const rule = {
          schemaVersion: 1,
          id: warn,
          version: 1,
          trigger: {
            kind: "geofence",
            regionId: street,
            transition: "entered",
            objectId: resident,
          },
          condition: null,
          bindings: [],
          budget: { cooldownMs: 0n, maxDepth: 2, maxFanout: 1 },
          intents: [
            {
              commandType: weather.type,
              commandVersion: weather.version,
              payload: { rainIntensity: { op: "literal", type: "integer", value: 7900n } },
            },
          ],
        };
        expect(
          await apply(
            "street-rule",
            ["rules"],
            [{ opId: "warn", action: "create", target: "rule", id: warn, symbol: null, rule }],
          ),
        ).toMatchObject({ status: "ready" });
        const operation = relocate(den, street, null, "carry");
        const carried = await apply("carry-den", ["entities"], [operation]);
        if (!("commands" in carried)) throw new Error(JSON.stringify(carried));
        expect(carried).toMatchObject({
          status: "ready",
          commands: [{ type: "world.space.move", receipt: { status: "committed" } }],
        });
        expect(await apply("carry-den", ["entities"], [operation])).toEqual(carried);
        await settleAuthoringRules(owner, runtime, ctx);
        const physical = await authoringPhysicalState(owner, scope, scope.timelineId);
        const shelter = physical.entities.find((entity) => entity.objectId === den);
        expect(shelter).toMatchObject({ spaceId: street });
        expect(physical.entities.find((entity) => entity.objectId === resident)).toMatchObject({
          spaceId: street,
          locationId: den,
          pose: shelter!.pose,
        });
        expect(physical.weather.rainIntensity).toBe(7900);
        await owner.withSqlClient(async (db) => {
          const result = await db.query(
            "SELECT timeline_id,trigger_command_id,disposition FROM clockgrove.rule_firings WHERE rule_id=$1",
            [warn],
          );
          expect(result.rows).toEqual([
            {
              timeline_id: scope.timelineId,
              trigger_command_id: carried.commands[0]!.commandId,
              disposition: "committed",
            },
          ]);
        });
        const gateway = "fixture.authored-gate";
        const ref = (id: string) => ({ id });
        const endpoints = { fromSpaceId: ref("den"), toSpaceId: ref("snack-house") };
        const applyGate = (
          action: "create" | "update" | "remove",
          fields: Record<string, unknown>,
        ) =>
          apply(
            `${action}-gate`,
            ["spaces"],
            [{ opId: "gate", target: "portal", action, ...fields }],
          );
        const portal = await applyGate("create", { id: gateway, symbol: null, ...endpoints });
        expect(portal).toMatchObject({
          status: "ready",
          commands: [{ type: "world.portal.create", receipt: { status: "committed" } }],
        });
        const branchState = () => authoringPhysicalState(owner, scope, scope.timelineId);
        expect((await branchState()).entities.find((e) => e.objectId === gateway)).toMatchObject({
          archetypeId: "fixture.gate-kind@1",
          portal: {
            status: "closed",
            endpoints: [
              { kind: "region", regionId: "den" },
              { kind: "region", regionId: "snack-house" },
            ],
          },
        });
        const opened = await submitAuthoringBranchCommand(
          owner,
          scope,
          "open-authored-gate",
          "portal.open",
          {
            schemaVersion: 1,
            portalId: gateway,
          },
        );
        expect(opened.status, JSON.stringify(opened.body)).toBe(200);
        const crossed = await submitAuthoringBranchCommand(
          owner,
          scope,
          "cross-authored-gate",
          "portal.use",
          {
            schemaVersion: 1,
            portalId: gateway,
            objectId: "fixture.den-stash",
            unitsPerSecond: 10000n,
          },
        );
        expect(crossed.status, JSON.stringify(crossed.body)).toBe(200);
        expect(
          (await branchState()).entities.find((e) => e.objectId === "fixture.den-stash"),
        ).toMatchObject({
          movement: { status: "completed", portalSteps: [{ portalId: gateway }] },
          pose: { coordinates: [30000n, 13000n] },
        });
        const installedGate = "fixture.fence-gate";
        expect(await applyGate("update", { id: ref(installedGate), ...endpoints })).toMatchObject({
          status: "ready",
        });
        expect(
          (await branchState()).entities.find((e) => e.objectId === installedGate)?.portal
            ?.endpoints,
        ).toEqual([
          { kind: "region", regionId: "den" },
          { kind: "region", regionId: "snack-house" },
        ]);
        expect(await applyGate("remove", { id: ref(installedGate) })).toMatchObject({
          status: "ready",
        });
        expect(
          (await branchState()).entities.find((e) => e.objectId === installedGate),
        ).not.toHaveProperty("portal");
        const beforeConflict = await authoringPhysicalState(owner, scope, scope.timelineId);
        expect(
          await apply(
            "occupied-den-conflict",
            ["entities"],
            [relocate(den, "fixture.neighborhood", null, null)],
          ),
        ).toMatchObject({
          status: "apply_failed",
          commands: [
            {
              type: "world.space.move",
              receipt: {
                status: "rejected",
                result: { value: { status: "refused", refusal: { code: "invalid-input" } } },
              },
            },
          ],
        });
        expect(await authoringPhysicalState(owner, scope, scope.timelineId)).toEqual(
          beforeConflict,
        );
        expect(await live()).toEqual(original);
        expect(await live()).toEqual(original);
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
