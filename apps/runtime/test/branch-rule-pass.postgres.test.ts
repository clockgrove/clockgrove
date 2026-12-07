import { decodeForkRequest } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlTimelineForks } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { testPlayerCaller } from "./trusted-context.js";
import { advanceCommand, connect } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-rule-pass.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)(
  "runs the branch rule pass on the native owner",
  () => runNativeWorldOwnerProcess(FILE, "fixture+fork-rule-cooldown", { timeoutMs: 180_000 }),
  210_000,
);

async function fork(owner: NativeWorldOwner, forkRequestId: string) {
  const request = decodeForkRequest({
    version: 1,
    forkRequestId,
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
  });
  const context = constructTrustedExecutionContext({
    ...owner.scope,
    ...testPlayerCaller,
    version: 1,
    principalId: "principal-runtime",
    worldMembershipId: "membership-runtime",
    personaId: "persona-runtime",
    roles: ["world-member"],
    grants: ["runtime:world-author"],
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    correlationId: forkRequestId,
    requestId: forkRequestId,
    codeVersion: "test",
    protocolVersion: 1,
  });
  const client = connect(owner.fixture.environment);
  try {
    return await new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    }).fork(context, request);
  } finally {
    await client.close();
  }
}

it.skipIf(parent)("evaluates a branch suffix using its forked controls and cooldowns", async () => {
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author','runtime:world-operate'],
      privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',privacy_ceiling->'allowedCategories' || '["private_cognition"]'::jsonb)
      WHERE principal_id='principal-runtime'`);
      const live = decodeOpaqueId(owner.scope.timelineId, "TimelineId");
      const submit = (
        timelineId: typeof live,
        id: string,
        type: string,
        payload: Record<string, unknown>,
      ) => {
        const command = advanceCommand(owner.world, id, 0n, null);
        return owner.submit(
          { ...command, type, target: { ...command.target, timelineId }, payload },
          { timelineId },
        );
      };
      const settle = async (timelineId: string) => {
        const query = new URLSearchParams({ ...owner.scope, timelineId });
        expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
          settled: true,
        });
      };
      const control = { schemaVersion: 1, ruleId: "beacon.rain-rise" };
      expect((await submit(live, "pre-cut-disable", "DisableRule", control)).status).toBe(200);
      // Establish a real pre-cut firing and a nonempty evaluator carry.
      expect(
        (
          await submit(live, "pre-cut-rain", "world.weather.set", {
            schemaVersion: 2,
            rainIntensity: 4000,
          })
        ).status,
      ).toBe(200);
      await settle(live);
      const cut = await fork(owner, "physical-rules");
      const branch = cut.branchTimelineId;
      const head = cut.manifest.partitionHeads[0]!;
      expect(BigInt(head.headSequence)).toBeGreaterThan(0n);
      expect(cut.manifest.ruleBaseline?.incomplete).toEqual([]);
      expect(cut.manifest.ruleBaseline?.carry[head.partitionId]?.cooldowns).toBeDefined();
      // Changing live after the cut must not change how the branch evaluates its first trigger.
      expect((await submit(live, "post-cut-enable", "EnableRule", control)).status).toBe(200);
      await settle(live);
      const liveResult = () =>
        owner.sql(`SELECT jsonb_build_array(
      (SELECT head_sequence FROM clockgrove.timeline_partitions WHERE timeline_id='${live}' AND partition_id='${head.partitionId}'),
      (SELECT count(*) FROM clockgrove.rule_firings WHERE timeline_id='${live}'),
      (SELECT carry FROM clockgrove.rule_pass_cursors WHERE timeline_id='${live}' AND partition_id='${head.partitionId}'))`);
      const prior = await liveResult();
      const response = await submit(branch, "branch-rain", "world.weather.set", {
        schemaVersion: 2,
        rainIntensity: 4000,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      await settle(branch);
      const fall = (command: string) =>
        owner.sql(
          `SELECT disposition || coalesce('/' || reason,'') FROM clockgrove.rule_firings WHERE timeline_id='${branch}' AND rule_id='beacon.rain-fall' AND trigger_command_id='${command}'`,
        );
      expect(await fall("branch-rain")).toBe("suppressed/cooldown");
      const advance = advanceCommand(
        owner.world,
        "after-branch-cooldown",
        BigInt(head.simulationTime) + 11n,
        null,
      );
      expect(
        (
          await owner.submit(
            { ...advance, target: { ...advance.target, timelineId: branch } },
            { timelineId: branch },
          )
        ).status,
      ).toBe(200);
      await settle(branch);
      for (const [id, rainIntensity] of [
        ["branch-clear", 1000],
        ["branch-next-rain", 4000],
      ] as const) {
        const changed = await submit(branch, id, "world.weather.set", {
          schemaVersion: 2,
          rainIntensity,
        });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        await settle(branch);
      }
      expect(await fall("branch-next-rain")).toBe("committed");
      expect(
        await owner.sql(
          `SELECT bool_and(disposition='suppressed' AND reason='disabled') FROM clockgrove.rule_firings WHERE timeline_id='${branch}' AND rule_id='beacon.rain-rise'`,
        ),
      ).toBe("t");
      expect(
        await owner.sql(
          `SELECT min(partition_sequence) FROM clockgrove.events WHERE timeline_id='${branch}' AND partition_id='${head.partitionId}'`,
        ),
      ).toBe(String(BigInt(head.headSequence) + 1n));
      expect(await liveResult()).toBe(prior);
    },
    { ruleExecution: "on" },
  );
});
