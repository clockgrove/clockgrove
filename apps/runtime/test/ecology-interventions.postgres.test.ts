// test-tier: 2
// test-seconds: 22
// test-claim: Reports incomplete analysis and trips installed population, starvation and
//   event-storm physical controls through attributed replayable native PostgreSQL commands, with
//   retry and disabled-control evidence.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import {
  decodeCanonicalDocument,
  decodeCanonicalNode,
  type EcologyControlEvidence,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { ECOLOGY_ENVELOPE_MEASURES } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { readEcologyInterventionReport } from "../src/ecology-interventions.js";
import { readEcologyMeasurements } from "../src/ecology-measurements.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/ecology-interventions.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)("reports incomplete ecology analysis on a native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference", {
    testNamePattern: "reports physical breaches without",
  }),
);
it.skipIf(parent)(
  "reports physical breaches without fabricating operational counters or commands",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const start = owner.world.birth.state.simulationTime;
      expect(
        (await owner.submit(advanceCommand(owner.world, "report-window", start + 1000n, null)))
          .status,
      ).toBe(200);
      const partitionId = await owner.sql(
        "SELECT partition_id FROM clockgrove.timeline_partitions ORDER BY head_sequence DESC LIMIT 1",
      );
      const scope = {
        tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
        worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
        timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
        partitionId: decodeOpaqueId(partitionId, "PartitionId"),
      };
      const authorization = {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
        privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
      };
      // Analysis thresholds deliberately straddle the native fixture's literal measurements.
      // These are not an installed policy or a runaway-population fixture.
      const declaration = {
        type: "clockgrove.ecology-envelope-policy",
        schemaVersion: 1,
        windowMs: 1000,
        measures: {
          ...Object.fromEntries(
            ECOLOGY_ENVELOPE_MEASURES.map((measure) => [
              measure,
              { min: 0, max: measure === "shelterUse" ? 10000 : Number.MAX_SAFE_INTEGER },
            ]),
          ),
          population: { min: 0, max: 2 },
          averageUnmetNeeds: { min: 0, max: 999 },
          eventVolume: { min: 0, max: 8 },
        },
        controls: {
          population: "fixture.on-choice",
          averageUnmetNeeds: "fixture.hunger-alarm",
          eventVolume: "fixture.storm-watch",
        },
      };
      const sequence = () =>
        owner
          .sql(
            `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE partition_id='${partitionId}'`,
          )
          .then(BigInt);
      const cut = await sequence();
      const report = (throughSequence = cut, policy = declaration) =>
        owner.withSqlClient((client) =>
          readEcologyInterventionReport(
            client,
            authorization,
            scope,
            {
              fromSimulationTime: start,
              throughSequence,
              packHash: owner.world.artifact.contentHash,
            },
            policy,
          ),
        );
      const measured = await report();
      expect(measured.status).toBe("incomplete");
      expect(measured.physicalStatus).toBe("outside");
      expect(measured.missing).toEqual(["modelCalls", "dormantActivations"]);
      expect(measured.commands).toEqual([]);
      expect(measured.violations).toEqual([
        {
          measure: "population",
          value: 3,
          min: 0,
          max: 2,
          ruleId: "fixture.on-choice",
          control: "unavailable",
        },
        {
          measure: "averageUnmetNeeds",
          value: 1000,
          min: 0,
          max: 999,
          ruleId: "fixture.hunger-alarm",
          control: "unavailable",
        },
        {
          measure: "eventVolume",
          value: 9,
          min: 0,
          max: 8,
          ruleId: "fixture.storm-watch",
          control: "unavailable",
        },
      ]);
      expect(await sequence()).toBe(cut);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.events WHERE event_type='RuleControlChanged'",
        ),
      ).toBe("0");
      await expect(report(cut, { ...declaration, windowMs: 999 })).rejects.toThrow(
        "duration must equal the declared windowMs",
      );
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-operate')",
      );
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "disable-analysis-control", 0n, null),
            type: "DisableRule",
            payload: { schemaVersion: 1, ruleId: "fixture.on-choice" },
          })
        ).status,
      ).toBe(200);
      const disabled = await report(await sequence());
      expect(disabled.physicalStatus).toBe("outside");
      expect(disabled.status).toBe("incomplete");
      expect(disabled.commands).toEqual([]);
      expect(disabled.violations[0]).toEqual({
        measure: "population",
        value: 3,
        min: 0,
        max: 2,
        ruleId: "fixture.on-choice",
        control: "disabled",
      });
      expect(await report()).toEqual(measured);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.events WHERE event_type='RuleControlChanged'",
        ),
      ).toBe("1");
    });
  },
);

it.skipIf(!parent)("trips installed physical ecology controls on a native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference+ecology-interventions", {
    testNamePattern: "trips population, starvation and event storm",
  }),
);
it.skipIf(parent)(
  "trips population, starvation and event storm controls with durable window evidence",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const start = owner.world.birth.state.simulationTime;
      const runtimeScope = {
        tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
        worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
        timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
        spaceId: decodeOpaqueId(owner.scope.spaceId, "SpaceId"),
      };
      const partitionId = decodeOpaqueId(
        await owner.sql(
          "SELECT partition_id FROM clockgrove.timeline_partitions ORDER BY head_sequence DESC LIMIT 1",
        ),
        "PartitionId",
      );
      const scope = { ...runtimeScope, partitionId };
      const authorization = {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
        privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
      };
      const sequence = async () =>
        BigInt(
          await owner.sql(
            `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE partition_id='${partitionId}'`,
          ),
        );
      expect(
        (await owner.submit(advanceCommand(owner.world, "ecology-baseline", start + 1000n, null)))
          .status,
      ).toBe(200);
      const baseline = await owner.withSqlClient(async (client) =>
        readEcologyMeasurements(client, authorization, scope, {
          fromSimulationTime: start,
          throughSequence: await sequence(),
          packHash: owner.world.artifact.contentHash,
        }),
      );
      expect(baseline.population).toBe(3);
      expect(baseline.averageUnmetNeeds).toBe(1000);
      // A burst of real weather commands contributes recorded events without introducing resources.
      for (let i = 0; i < 12; i++)
        expect(
          (
            await owner.submit({
              ...advanceCommand(owner.world, `ecology-storm-${i}`, 0n, null),
              type: "world.weather.set",
              payload: { schemaVersion: 2, rainIntensity: 0 },
            })
          ).status,
        ).toBe(200);
      // Fifteen simulated days run in one bounded catch-up: real conception/birth and hunger progress.
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "ecology-accelerated", start + 15n * 86_400_000n, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          )
        ).status,
      ).toBe(200);
      const cut = await sequence();
      const window = {
        fromSimulationTime: start,
        throughSequence: cut,
        packHash: owner.world.artifact.contentHash,
      };
      const pass = (sample = window) =>
        owner.withSqlClient((client) =>
          new PostgreSqlCommandOwner(client).runEcologyInterventions(runtimeScope, sample),
        );
      await expect(pass({ ...window, packHash: "0".repeat(64) })).rejects.toThrow(
        "ecology pack hash mismatch",
      );
      expect(await sequence()).toBe(cut);
      const result = await pass();
      expect(result).toBeDefined();
      expect(result!.report.status).toBe("incomplete");
      expect(result!.report.physicalStatus).toBe("outside");
      expect(result!.report.missing).toEqual(["modelCalls", "dormantActivations"]);
      expect(result!.report.measurements.population).toBe(4);
      expect(result!.report.measurements.averageUnmetNeeds).toBeGreaterThan(1000);
      const hunger = await owner.withSqlClient(async (client) => {
        const rows = await client.query(
          "SELECT payload FROM clockgrove.events WHERE event_type='needs.changed'",
        );
        return rows.rows.map(
          (row) =>
            (
              decodeCanonicalNode(
                (row as { payload: { kernelEvent: unknown } }).payload.kernelEvent,
              ) as { payload: { meters: { name: string; value: number }[] } }
            ).payload.meters.find((m) => m.name === "hunger")!.value,
        );
      });
      expect([
        Math.max(...hunger),
        result!.report.measurements.averageUnmetNeeds,
        result!.report.measurements.eventVolume,
      ]).toEqual([10000, 3741, 1051]);

      expect(
        result!.report.violations.map(({ measure, ruleId, control }) => ({
          measure,
          ruleId,
          control,
        })),
      ).toEqual([
        { measure: "population", ruleId: "fixture.on-choice", control: "unavailable" },
        { measure: "averageUnmetNeeds", ruleId: "fixture.hunger-alarm", control: "unavailable" },
        { measure: "eventVolume", ruleId: "fixture.storm-watch", control: "unavailable" },
      ]);
      expect(result!.controls.map(({ outcome }) => outcome)).toEqual([
        "committed",
        "committed",
        "committed",
      ]);
      expect(await sequence()).toBe(cut + 3n);
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.events WHERE event_type='lifecycle.born'"),
      ).toBe("1");
      expect(
        await owner.sql(
          `SELECT string_agg((payload->>'ruleId') || '/' || (payload->>'enabled') || '/' || principal_id || '/' || (attribution->>'effectiveActorId'), ' ' ORDER BY payload->>'ruleId') FROM clockgrove.events WHERE event_type='RuleControlChanged'`,
        ),
      ).toBe(
        `fixture.hunger-alarm/false/system:world:${scope.worldId}/clockgrove:ecology fixture.on-choice/false/system:world:${scope.worldId}/clockgrove:ecology fixture.storm-watch/false/system:world:${scope.worldId}/clockgrove:ecology`,
      );
      expect(await pass()).toEqual(result);
      expect(await sequence()).toBe(cut + 3n);
      const disabled = await pass({ ...window, throughSequence: cut + 3n });
      expect(disabled!.report.physicalStatus).toBe("outside");
      expect(disabled!.report.violations.map(({ control }) => control)).toEqual([
        "disabled",
        "disabled",
        "disabled",
      ]);
      expect(disabled!.controls).toEqual([]);
      expect(await sequence()).toBe(cut + 3n);
      const commands = await owner.withSqlClient(async (client) => {
        const rows = await client.query(
          "SELECT convert_from(command_bytes,'UTF8') AS command FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=ANY($2::text[]) AND status='committed' ORDER BY command_id",
          [scope.tenantId, result!.controls.map(({ commandId }) => commandId)],
        );
        return rows.rows.map(
          (row) =>
            decodeCanonicalDocument((row as { command: string }).command) as {
              type: string;
              payload: { schemaVersion: number; ruleId: string; evidence: EcologyControlEvidence };
            },
        );
      });
      expect(commands).toHaveLength(3);
      expect(commands.map(({ type }) => type)).toEqual([
        "EcologyIntervention",
        "EcologyIntervention",
        "EcologyIntervention",
      ]);
      expect(
        commands.map(({ payload }) => payload).sort((a, b) => a.ruleId.localeCompare(b.ruleId)),
      ).toEqual(
        result!.report.violations
          .map(({ ruleId, measure, value, min, max }) => ({
            schemaVersion: 1,
            ruleId,
            evidence: {
              ...window,
              throughSimulationTime: start + 15n * 86_400_000n,
              ruleId,
              violations: [{ measure, value, min, max }],
            },
          }))
          .sort((a, b) => a.ruleId!.localeCompare(b.ruleId!)),
      );
    });
  },
);
