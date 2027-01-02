// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: A native branch runs physical rule commands with fork-pinned controls and cooldowns
//   without changing live
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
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
      const cut = await forkFixtureWorld(owner, "physical-rules");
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

it.skipIf(parent)(
  "records per-preview and world stops without advancing stopped simulations",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await owner.reset();
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author','runtime:world-operate','runtime:world-inspect'],
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}'
      WHERE principal_id='principal-runtime'`);
        const live = decodeOpaqueId(owner.scope.timelineId, "TimelineId");
        const firstFork = await forkFixtureWorld(owner, "activity-a");
        const baseTime = BigInt(firstFork.manifest.partitionHeads[0]!.simulationTime);
        const a = firstFork.branchTimelineId;
        const b = (await forkFixtureWorld(owner, "activity-b")).branchTimelineId;
        const control = (commandId: string, branchTimelineId: string | null, stopped: boolean) =>
          owner.request("/v1/runtime/previews/activity", {
            version: 1,
            ...owner.scope,
            commandId,
            branchTimelineId,
            stopped,
          });
        const advance = (timelineId: typeof live, id: string, to: bigint) => {
          const command = advanceCommand(owner.world, id, baseTime + to, null);
          return owner.submit(
            { ...command, target: { ...command.target, timelineId } },
            { timelineId },
          );
        };
        const ruleCall = (
          timelineId: typeof live,
          path: string,
          fields: Record<string, string> = {},
        ) =>
          owner.request(
            `/scene/${path}?${new URLSearchParams({ ...owner.scope, timelineId, ...fields })}`,
            null,
          );
        const count = (table: string, timelineId: string) =>
          owner.sql(`SELECT count(*) FROM clockgrove.${table} WHERE timeline_id='${timelineId}'`);
        const first = await control("stop-a", a, true);
        expect(first.body).toEqual({ commandId: "stop-a", branchTimelineId: a, stopped: true });
        expect((await advance(a, "a-new", 10n)).body).toMatchObject({ error: "branch_stopped" });
        expect(await count("timeline_partitions", a)).toBe("0");
        // Hold B's first post-commit rule pass so an ordinary queued callback arrives after the stop.
        await ruleCall(b, "rule-fault", { stage: "hold", on: "true" });
        const prior = await advance(b, "b-first", 10n);
        expect(prior.status, JSON.stringify(prior.body)).toBe(200);
        expect((await control("stop-world", null, true)).status).toBe(200);
        const future = (await forkFixtureWorld(owner, "activity-future")).branchTimelineId;
        expect((await advance(future, "future-first", 10n)).body).toMatchObject({
          error: "branch_stopped",
        });
        await ruleCall(b, "rule-fault", { stage: "hold", on: "false" });
        expect((await ruleCall(b, "rule-passes")).body).toEqual({ settled: false });
        expect(
          await owner.sql(`SELECT bool_and(p.head_sequence > coalesce(c.covered_sequence,s.fork_head_sequence,0))
          FROM clockgrove.timeline_partitions p JOIN clockgrove.partition_states s USING(tenant_id,timeline_id,partition_id)
          LEFT JOIN clockgrove.rule_pass_cursors c USING(tenant_id,timeline_id,partition_id)
          WHERE p.timeline_id='${b}'`),
        ).toBe("t");
        expect(await count("rule_pass_cursors", b)).toBe("0");
        expect((await advance(b, "b-first", 10n)).body).toEqual(prior.body);
        expect((await control("resume-a", a, false)).status).toBe(200);
        expect((await advance(a, "a-new", 10n)).body).toMatchObject({ error: "branch_stopped" });
        const liveEvents = await count("events", live);
        expect((await control("stop-a", a, true)).body).toEqual(first.body);
        expect((await control("stop-a", a, false)).body).toMatchObject({
          error: "preview_control_conflict",
        });
        expect(await count("events", live)).toBe(liveEvents);
        expect((await advance(live, "live-still-running", 10n)).status).toBe(200);
        expect((await control("resume-world", null, false)).status).toBe(200);
        expect((await advance(a, "a-new", 10n)).status).toBe(200);
        expect((await advance(future, "future-first", 10n)).status).toBe(200);
        expect((await advance(b, "b-next", 20n)).status).toBe(200);
        expect((await ruleCall(b, "rule-passes")).body).toEqual({ settled: true });
        expect(await count("rule_pass_cursors", b)).toBe("1");

        const scope = { ...owner.scope, timelineId: b };
        const configure = (wallTime: string) =>
          owner.request("/autonomous/configure", {
            scope,
            wallTime,
            enabled: false,
            schedule: false,
            commandLimit: 1,
            // Preview stop/resume is independent of the wall-clock activation start budget.
            startBudget: false,
          });
        expect((await configure("1900000000000")).status).toBe(200);
        const clock = advanceCommand(owner.world, "b-resume-clock", 0n, null);
        const running = await owner.submit(
          {
            ...clock,
            type: "ResumeWorld",
            target: { ...clock.target, timelineId: b },
            payload: { schemaVersion: 1 },
          },
          { timelineId: b },
        );
        expect(running.status, JSON.stringify(running.body)).toBe(200);
        expect((await control("stop-running-b", b, true)).status).toBe(200);
        expect((await configure("1900000001000")).status).toBe(200);
        const clockState = () =>
          owner.sql(`SELECT jsonb_build_array(clock_admitted_horizon,simulation_time,
          (SELECT count(*) FROM clockgrove.clock_admissions WHERE timeline_id='${b}'),
          (SELECT count(*) FROM clockgrove.events WHERE timeline_id='${b}')) FROM clockgrove.partition_states WHERE timeline_id='${b}'`);
        const beforeAlarm = await clockState();
        const deferred = await owner.request("/advance-clock", scope);
        expect(deferred.status, JSON.stringify(deferred.body)).toBe(200);
        expect(deferred.body).toMatchObject({ alarm: expect.any(Number) });
        expect(await clockState()).toBe(beforeAlarm);
        expect((await control("allow-running-b", b, false)).status).toBe(200);
        expect((await owner.request("/advance-clock", scope)).status).toBe(200);
        expect(await clockState()).not.toBe(beforeAlarm);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.preview_activity_receipts WHERE command_id='stop-a'",
          ),
        ).toBe("1");
        expect(
          await owner.sql(
            "SELECT string_agg(reason_code, ',' ORDER BY reason_code) FROM clockgrove.inspector_accesses WHERE subject='preview-activity' AND decision='allow' AND entry_id='stop-a'",
          ),
        ).toBe("failed,served,served");
      },
      { ruleExecution: "on" },
    );
  },
);

it.skipIf(parent)(
  "reports a fork settled at its own head while its parent's rule pass is outstanding",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-operate','runtime:world-inspect'])),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}'
      WHERE principal_id='principal-runtime'`);
        const live = decodeOpaqueId(owner.scope.timelineId, "TimelineId");
        const cut = await forkFixtureWorld(owner, "settled-fork");
        const fork = cut.branchTimelineId;
        const partitionId = cut.manifest.partitionHeads[0]!.partitionId;
        const rain = async (timelineId: typeof live, id: string) => {
          const command = advanceCommand(owner.world, id, 0n, null);
          const response = await owner.submit(
            {
              ...command,
              type: "world.weather.set",
              target: { ...command.target, timelineId },
              payload: { schemaVersion: 2, rainIntensity: 4000 },
            },
            { timelineId },
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
        };
        const ruleCall = (
          timelineId: typeof live,
          path: string,
          fields: Record<string, string> = {},
        ) =>
          owner.request(
            `/scene/${path}?${new URLSearchParams({ ...owner.scope, timelineId, ...fields })}`,
            null,
          );
        // [head, cursor] of one timeline's partition; the cursor is null before its first pass.
        const coverage = (timelineId: typeof live) =>
          owner.sql(`SELECT jsonb_build_array(p.head_sequence, c.covered_sequence)
          FROM clockgrove.timeline_partitions p
          LEFT JOIN clockgrove.rule_pass_cursors c USING (tenant_id,timeline_id,partition_id)
          WHERE p.timeline_id='${timelineId}' AND p.partition_id='${partitionId}'`);
        // The parent continues past the cut, and its rule pass has not run when the fork settles.
        await ruleCall(live, "rule-fault", { stage: "hold", on: "true" });
        await rain(live, "parent-rain");
        await rain(fork, "fork-rain");
        expect((await ruleCall(fork, "rule-passes")).body).toEqual({ settled: true });
        const [forkHead, forkCursor] = JSON.parse(await coverage(fork)) as [number, number | null];
        expect(forkHead).toBeGreaterThan(Number(cut.manifest.partitionHeads[0]!.headSequence));
        expect(forkCursor).toBe(forkHead);
        for (const stopped of [true, false]) {
          const commandId = stopped ? "stop-settled-fork" : "resume-settled-fork";
          const activity = await owner.request("/v1/runtime/previews/activity", {
            version: 1,
            ...owner.scope,
            commandId,
            branchTimelineId: fork,
            stopped,
          });
          expect(activity.status, JSON.stringify(activity.body)).toBe(200);
          expect(activity.body).toEqual({ commandId, branchTimelineId: fork, stopped });
          expect((await ruleCall(fork, "rule-passes")).body).toEqual({ settled: !stopped });
          expect(JSON.parse(await coverage(fork))).toEqual([forkHead, forkCursor]);
        }
        const [parentHead, parentCursor] = JSON.parse(await coverage(live)) as [
          number,
          number | null,
        ];
        expect(parentHead).toBeGreaterThan(Number(cut.manifest.partitionHeads[0]!.headSequence));
        expect(parentCursor).toBeNull();
        await ruleCall(live, "rule-fault", { stage: "hold", on: "false" });
        expect((await ruleCall(live, "rule-passes")).body).toEqual({ settled: true });
        expect(JSON.parse(await coverage(fork))).toEqual([forkHead, forkCursor]);
      },
      { ruleExecution: "on" },
    );
  },
);
