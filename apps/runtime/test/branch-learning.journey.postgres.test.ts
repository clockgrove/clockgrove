import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeOpaqueId, decodeRecordedWhy } from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import { beliefRevisionId } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-learning.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "learns and makes decisions through ordinary branch commands",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "revises the keeper's inherited belief after only the fork eats",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const first = await exerciseFork(owner);
        await owner.reset();
        expect(await exerciseFork(owner)).toEqual(first);
      },
      { ruleExecution: "on" },
    );
  },
  240_000,
);

async function exerciseFork(owner: NativeWorldOwner) {
  const live = decodeOpaqueId(owner.scope.timelineId, "TimelineId");
  const keeper = "fixture.keeper";
  const dish = "fixture.snack-dish";
  const time =
    BigInt(
      await owner.sql(
        `SELECT simulation_time FROM clockgrove.partition_states WHERE timeline_id='${live}'`,
      ),
    ) + 21_600_000n;
  await owner.sql(
    `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-command','runtime:world-inspect','runtime:world-observe'])), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence","conversation"]}' WHERE timeline_id='${live}' AND principal_id='principal-runtime'`,
  );
  const commands: ReturnType<typeof advanceCommand>[] = [];
  const submit = async (timelineId: typeof live, command: ReturnType<typeof advanceCommand>) => {
    const addressed = { ...command, target: { ...command.target, timelineId } };
    commands.push(addressed);
    const response = await owner.submit(addressed, { timelineId });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  };
  const settle = async (timelineId: typeof live) => {
    const query = new URLSearchParams({ ...owner.scope, timelineId });
    await owner.request(`/scene/perception-passes?${query}`, null);
    const rules = await owner.request(`/scene/rule-passes?${query}`, null);
    expect(rules.body).toEqual({ settled: true });
  };
  const meal = async (timelineId: typeof live, id: string) => {
    const revision = BigInt(
      await owner.sql(
        `SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${timelineId}'`,
      ),
    );
    await submit(timelineId, {
      ...advanceCommand(owner.world, id, time, revision),
      type: "resource.consume",
      payload: {
        schemaVersion: 1,
        objectId: dish,
        consumerId: keeper,
        kind: "food",
        quantity: 1,
      },
    });
    await settle(timelineId);
  };
  const belief = async (timelineId: typeof live) => {
    const row =
      await owner.sql(`SELECT json_build_object('id',belief_id,'revision',revision,'event',revision_event_id,'confidence',confidence)
         FROM clockgrove.actor_beliefs WHERE timeline_id='${timelineId}' AND actor_id='${keeper}' AND payload->'proposition'->>'subject'='${dish}'`);
    return row
      ? (JSON.parse(row) as {
          id: string;
          revision: number;
          event: string;
          confidence: number;
        })
      : undefined;
  };
  await submit(
    live,
    advanceCommand(owner.world, "learning-start", time, null, {
      maxInputs: 1024,
      maxEvents: 4096,
    }),
  );
  await meal(live, "initial-meal");
  const base = await belief(live);
  if (!base) throw new Error("initial meal must form the keeper belief");
  const fork = await forkFixtureWorld(owner, "ordinary-learning");
  const branch = fork.branchTimelineId;
  expect(fork.manifest.ruleBaseline?.incomplete).toEqual([]);
  expect(fork.manifest.baseSnapshots[0]?.coveredPartitionSequence).toBe(
    fork.manifest.partitionHeads[0]?.headSequence,
  );
  expect(await belief(branch)).toBeUndefined();
  // A private inspector must hold the branch's own current membership in addition to its pinned authority.
  await owner.sql(`INSERT INTO clockgrove.world_memberships
            SELECT (jsonb_populate_record(m, jsonb_build_object('timeline_id','${branch}',
              'membership_id',membership_id || ':branch'))).*
            FROM clockgrove.world_memberships m WHERE timeline_id='${live}' AND principal_id='principal-runtime'`);
  // The first ordinary command lazily materializes the branch before its scoped revision is addressed.
  await submit(branch, advanceCommand(owner.world, "branch-now", time, null));
  const branchQuery = new URLSearchParams({ ...owner.scope, timelineId: branch });
  const fault = (on: boolean) =>
    owner.request(`/scene/perception-fault?${branchQuery}&on=${on}`, null);
  await fault(true);
  await meal(branch, "only-branch-eats");
  expect(await belief(branch)).toBeUndefined();
  await fault(false);
  await submit(branch, advanceCommand(owner.world, "branch-catch-up", time + 60_000n, null));
  await settle(branch);
  const changed = await belief(branch);
  expect(changed).toMatchObject({
    id: base.id,
    revision: base.revision + 1,
    event: beliefRevisionId(base.id, branch, base.revision + 1),
  });
  if (!changed) throw new Error("branch meal must revise the belief");
  expect(changed.confidence).not.toBe(base.confidence);
  expect(await belief(live)).toEqual(base);
  const decisions = [];
  for (const [timelineId, expected] of [
    [live, base],
    [branch, changed],
  ] as const) {
    const ref = `learned:${expected.id}@${expected.revision}`;
    let found = false;
    for (let step = 1; step <= 20 && !found; step++) {
      const cmd = advanceCommand(
        owner.world,
        `${timelineId === live ? "live" : "branch"}-hungry-${step}`,
        time + BigInt(step) * 21_600_000n,
        null,
      );
      await submit(timelineId, cmd);
      const traces = await owner.sql(`SELECT result->'projectionDelta'->'decisionTraces'->'drafts'
        FROM clockgrove.command_receipts WHERE command_id='${cmd.commandId}'`);
      if (!traces) continue;
      const drafts = decodeCanonicalNode(JSON.parse(traces)) as readonly {
        decision: DecisionTrace;
      }[];
      const draft = drafts.findIndex(
        ({ decision }) =>
          decision.objectId === keeper && decision.selectedAction.kind === "seek-food",
      );
      const decision = drafts[draft]?.decision;
      if (!decision) continue;
      const row = await owner.sql(`SELECT document FROM clockgrove.decision_cognition_reads
        WHERE timeline_id='${timelineId}' AND command_id='${cmd.commandId}' AND draft_index=${draft} AND object_id='${keeper}'`);
      expect(row, "the first hungry decision must retain the cognition it used").not.toBe("");
      const document: unknown = JSON.parse(row);
      const decoded = decodeCanonicalNode(document) as {
        reads: { ref: string; value: number; targetObjectId: string }[];
      };
      expect(decoded.reads).toContainEqual(
        expect.objectContaining({ ref, value: expected.confidence, targetObjectId: dish }),
      );
      const why = await owner.request("/v1/runtime/why", {
        version: 1,
        ...owner.scope,
        timelineId,
        commandId: cmd.commandId,
      });
      expect(why.status).toBe(200);
      expect(decodeRecordedWhy(why.body).traces.drafts[draft]).toMatchObject({
        objectId: keeper,
      });
      const inspection = {
        version: 1,
        ...owner.scope,
        timelineId,
        commandId: cmd.commandId,
        draftIndex: draft,
      };
      const detail = await owner.request("/v1/runtime/decision-cognition", inspection);
      expect(detail.status, JSON.stringify(detail.body)).toBe(200);
      expect(
        (detail.body as { revisions: { eventId: string }[] }).revisions.map(
          (entry) => entry.eventId,
        ),
      ).toContain(expected.event);
      const other = timelineId === live ? branch : live;
      expect(
        (
          await owner.request("/v1/runtime/decision-cognition", {
            ...inspection,
            timelineId: other,
          })
        ).status,
      ).toBe(404);
      expect([...decision.beliefRefs, ...decision.memoryRefs].sort()).toEqual(
        decoded.reads.map((entry) => entry.ref),
      );
      expect(decision.selectedAction).toEqual({ kind: "seek-food", targetObjectId: dish });
      decisions.push({
        timelineId,
        commandId: cmd.commandId,
        decision,
        reads: document,
      });
      found = true;
    }
    expect(found, `hungry decision on ${timelineId} citing ${ref}`).toBe(true);
  }
  await settle(branch);
  const privateEvents =
    await owner.sql(`SELECT json_agg(json_build_array(event_id,event_type,payload,payload_hash) ORDER BY actor_id,actor_sequence)
      FROM clockgrove.cognitive_events WHERE timeline_id='${branch}'`);
  return { commands, base, changed, decisions, privateEvents };
}
