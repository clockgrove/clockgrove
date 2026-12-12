import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { readEcologyMeasurements } from "../src/ecology-measurements.js";
import { advanceCommand } from "./world-fixture.js";
import { authoringFixture } from "./world-owner/authoring.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/ecology-measurements.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)("samples ecology from a native journal", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
);
it.skipIf(parent)("pins physical measures and a replayable bounded journal window", async () => {
  await withNativeWorldOwner(async (owner) => {
    const start = owner.world.birth.state.simulationTime;
    const advance = advanceCommand(owner.world, "ecology-window", start + 1000n, null);
    expect((await owner.submit(advance)).status).toBe(200);
    const sequence = BigInt(
      await owner.sql(
        "SELECT head_sequence FROM clockgrove.timeline_partitions ORDER BY head_sequence DESC LIMIT 1",
      ),
    );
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
    const window = {
      fromSimulationTime: start,
      throughSequence: sequence,
      packHash: owner.world.artifact.contentHash,
    };
    const sample = () =>
      owner.withSqlClient((client) =>
        readEcologyMeasurements(client, authorization, scope, window),
      );
    const measured = await sample();
    // Finalization integrates one water holder, three needs/wellbeing pairs and two plants.
    expect(
      await owner.sql(`SELECT string_agg(event_type, ',' ORDER BY event_type)
      FROM clockgrove.events WHERE partition_id = '${partitionId}'
      AND simulation_time > ${start} AND partition_sequence <= ${sequence}`),
    ).toBe(
      "growth.integrated,growth.integrated,needs.changed,needs.changed,needs.changed,resource.weather-integrated,wellbeing.integrated,wellbeing.integrated,wellbeing.integrated",
    );
    expect(measured).toEqual({
      population: 3,
      foodAvailability: 4096,
      averageUnmetNeeds: 1000,
      shelterUse: 3333,
      eventVolume: 9,
      storageGrowth: measured.storageGrowth,
    });
    expect(measured.storageGrowth).toBe(
      Number(
        await owner.sql(
          `SELECT sum(octet_length(event_bytes)) FROM clockgrove.events WHERE partition_id = '${partitionId}' AND simulation_time > ${start} AND partition_sequence <= ${sequence}`,
        ),
      ),
    );
    const branch = await authoringFixture(owner, "ecology-cut");
    const branchScope = {
      ...scope,
      timelineId: branch.cut.branchTimelineId,
      spaceId: branch.head.spaceId,
    };
    const branchWindow = { ...window, throughSequence: BigInt(branch.head.headSequence) };
    const sampleBranch = (target = branchScope, reader = authorization, cut = branchWindow) =>
      owner.withSqlClient((client) => readEcologyMeasurements(client, reader, target, cut));
    expect(await sampleBranch()).toEqual({
      population: 3,
      foodAvailability: 4096,
      averageUnmetNeeds: 1000,
      shelterUse: 3333,
      eventVolume: 0,
      storageGrowth: 0,
    });
    await expect(
      sampleBranch({
        ...branchScope,
        partitionId: decodeOpaqueId("wrong-partition", "PartitionId"),
      }),
    ).rejects.toThrow();
    await expect(
      sampleBranch(branchScope, {
        ...authorization,
        privacyCeiling: { version: 1, allowedCategories: [] },
      }),
    ).rejects.toThrow();
    await expect(
      sampleBranch(branchScope, authorization, { ...branchWindow, packHash: "wrong-pack" }),
    ).rejects.toThrow("branch_base_mismatch");
    expect(Object.keys(measured)).not.toContain("modelCalls");
    expect(Object.keys(measured)).not.toContain("dormantActivations");
    expect((await owner.submit(advance)).status).toBe(200);
    expect(await sample()).toEqual(measured);
    expect(
      (await owner.submit(advanceCommand(owner.world, "later-window", start + 2000n, null))).status,
    ).toBe(200);
    expect(await sample()).toEqual(measured);
    await expect(
      owner.withSqlClient((client) =>
        readEcologyMeasurements(client, authorization, scope, {
          ...window,
          fromSimulationTime: start + 1000n,
        }),
      ),
    ).rejects.toThrow("ecology window must end after its start");
  });
});
