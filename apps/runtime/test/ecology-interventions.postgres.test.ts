import { decodeOpaqueId } from "@clockgrove/contracts";
import { ECOLOGY_ENVELOPE_MEASURES } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { readEcologyInterventionReport } from "../src/ecology-interventions.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/ecology-interventions.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)("reports incomplete ecology analysis on a native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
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
