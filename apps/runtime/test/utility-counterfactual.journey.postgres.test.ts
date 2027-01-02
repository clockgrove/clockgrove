// test-tier: 2
// test-seconds: 7.4
// test-claim: A preview author can rerun the original utility score for a retained command draft
//   and write only the child comparison receipt.
// test-reason: Provisions a real world, commits a scheduled decision, and checks the older and
//   newer preview cuts and live author revocation.

import { decodeRecordedWhy } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { readCounterfactualOverMcp } from "./counterfactual-fixture.js";
import { grantPolicyAccess, MEMBER } from "./policy-wake-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { forkAsFixtureMember as fork } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/utility-counterfactual.journey.postgres.test.ts";
it("compares the captured scorer inputs of a committed routine draft at a child preview's cut", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author')",
      );
      const before = await fork(owner, "before-utility");
      const commandId = "utility-scheduled-source";
      const committed = await owner.submit(
        advanceCommand(
          owner.world,
          commandId,
          owner.world.birth.state.simulationTime + 86_400_000n,
          null,
        ),
      );
      expect(committed.status, JSON.stringify(committed.body)).toBe(200);
      const why = await owner.request(
        "/v1/runtime/why",
        { version: 1, ...owner.scope, commandId },
        MEMBER,
      );
      const publicWhy = decodeRecordedWhy(why.body);
      const recorded = publicWhy.traces.drafts.find((draft) => draft.objectId === "fixture.keeper");
      if (!recorded) throw new Error("committed keeper draft expected");
      // Append a malformed capture as an integrity attack; immutable source evidence stays intact.
      await owner.sql(`INSERT INTO clockgrove.decision_utility_inputs
        (tenant_id,timeline_id,partition_id,command_id,draft_index,principal_id,authority_decision_id,document,input_hash)
        SELECT tenant_id,timeline_id,partition_id,command_id,2147483647,principal_id,authority_decision_id,document,'${"0".repeat(64)}'
        FROM clockgrove.decision_utility_inputs WHERE command_id='${commandId}' AND draft_index=${recorded.draftIndex}`);
      const preview = await fork(owner, "utility-comparison");
      const canon = () =>
        owner.sql(`SELECT (SELECT count(*) FROM clockgrove.command_receipts),
        (SELECT count(*) FROM clockgrove.events),(SELECT count(*) FROM clockgrove.cognitive_events),
        (SELECT count(*) FROM clockgrove.agent_runs),(SELECT count(*) FROM clockgrove.event_dispatches)`);
      // Perception records the committed advance after the command returns, in the transaction that
      // moves its cursor: the read-only baseline starts once the cursor covers every live partition.
      await waitForOwnerSql(
        owner.sql,
        `SELECT count(*) FROM (SELECT partition_id, max(partition_sequence) AS head FROM clockgrove.events
          WHERE timeline_id='${owner.scope.timelineId}' GROUP BY partition_id) live
          LEFT JOIN clockgrove.perception_cursors cursor ON cursor.timeline_id='${owner.scope.timelineId}'
            AND cursor.partition_id=live.partition_id
          WHERE cursor.covered_sequence IS DISTINCT FROM live.head`,
        "0",
      );
      const beforeReads = await canon();
      const input = {
        version: 1,
        ...owner.scope,
        commandId,
        draftIndex: recorded.draftIndex,
        previewTimelineId: preview.branchTimelineId,
        interventions: [{ kind: "need", need: "hunger", value: 3500 }],
      };
      const compare = (args = input) =>
        owner.request("/v1/runtime/why/counterfactual", args, MEMBER);
      const unavailable = { status: "unavailable", reason: "source-or-preview-unavailable" };
      expect(
        (await compare({ ...input, previewTimelineId: before.branchTimelineId })).body,
      ).toEqual(unavailable);
      expect((await compare({ ...input, draftIndex: 2147483647 })).body).toEqual({
        status: "baseline_mismatch",
      });
      const result = await compare();
      expect(await readCounterfactualOverMcp(owner, input)).toEqual({
        status: result.status,
        body: result.body,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body).toMatchObject({
        status: "compared",
        previewTimelineId: preview.branchTimelineId,
        privacyClass: "private_cognition",
        scope: { evaluator: "clockgrove.routine-utility", version: 1 },
        actual: { label: "actual", trace: recorded },
        hypothetical: {
          label: "hypothetical",
          trace: {
            inputRevision: recorded.inputRevision,
            objectId: "fixture.keeper",
            candidates: expect.arrayContaining([
              expect.objectContaining({
                features: expect.arrayContaining([{ name: "hunger", value: "3500" }]),
              }),
            ]),
          },
        },
      });
      const receipt = () =>
        owner.sql(
          "SELECT string_agg(timeline_id,'/') FROM clockgrove.inspector_accesses WHERE subject='counterfactual-why' AND decision='allow'",
        );
      const selectedWhy = async () =>
        decodeRecordedWhy(
          (
            await owner.request(
              "/v1/runtime/why",
              {
                version: 1,
                ...owner.scope,
                commandId,
                counterfactualPreviewTimelineId: preview.branchTimelineId,
              },
              MEMBER,
            )
          ).body,
        );
      expect(await selectedWhy()).toMatchObject({
        privacyClass: "private_cognition",
        counterfactual: {
          draftIndex: recorded.draftIndex,
          evaluator: "clockgrove.routine-utility",
          actual: { label: "actual", outcome: recorded.selectedAction.kind },
          hypothetical: { label: "hypothetical" },
        },
      });
      expect(await receipt()).toBe([preview.branchTimelineId, preview.branchTimelineId].join("/"));
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author')",
      );
      expect((await compare()).body).toEqual(unavailable);
      expect(await selectedWhy()).toEqual(publicWhy);
      expect(await canon()).toBe(beforeReads);
      expect(await receipt()).toBe([preview.branchTimelineId, preview.branchTimelineId].join("/"));
    },
    { modelRoutes: false },
  );
}, 180_000);
