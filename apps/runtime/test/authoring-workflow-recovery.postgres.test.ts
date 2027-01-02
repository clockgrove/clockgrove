// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 24
// test-claim: Every nonterminal workflow state survives lost runtime storage and native effect
//   acknowledgements with exact fork, apply and promotion identities.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { decodeAuthoringWorkflowView, decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlAuthoringWorkflowStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { abandonDurablePreview } from "../src/authoring-workflow-effects.js";
import {
  nativeAuthoringFixture,
  nonterminalAuthoringStates,
} from "./world-owner/authoring-workflow.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/authoring-workflow-recovery.postgres.test.ts";
const forks =
  "SELECT count(*) FROM clockgrove.fork_manifests WHERE fork_request_id LIKE '$RUN:%:preview_creating'";
const applies = `SELECT count(*) FROM clockgrove.changeset_applications a JOIN clockgrove.command_receipts r USING(tenant_id,command_id)
  WHERE changeset_id='$RUN' AND r.status='committed'`;
const promotions =
  "SELECT count(*) FROM clockgrove.promotions WHERE promotion_id LIKE '$RUN:%:promoting'";

it("restarts at every nonterminal authoring state and recovers committed native effects after lost acknowledgements", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      const f = await nativeAuthoringFixture(owner, "recover-all-states", true);
      const admitted = decodeCanonicalNode(
        JSON.parse(
          await f.truth(
            "SELECT request::text FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
          ),
        ),
      ) as { changeset: object };
      const applicationRunId = "deferred-preview";
      const body = (applicationRunId: string) => ({
        ...f.scope,
        version: 1,
        applicationRunId,
        changeset: encodeCanonicalNode({ ...admitted.changeset, changesetId: applicationRunId }),
      });
      const start = async (mode?: string, run = applicationRunId) =>
        owner.fetch(
          new Request(new URL("/v1/runtime/authoring-workflow/start", await owner.origin()), {
            method: "POST",
            headers: {
              authorization: `Bearer ${await owner.token()}`,
              "content-type": "application/json",
              ...(mode ? { "x-clockgrove-authoring": mode } : {}),
            },
            body: JSON.stringify(body(run)),
          }),
        );
      const progress = async (mode: string, run = applicationRunId) => {
        const response = await start(mode, run);
        const view = decodeAuthoringWorkflowView(await response.json());
        expect(response.status).toBe(200);
        return { status: response.headers.get("x-clockgrove-authoring-status"), ...view.snapshot };
      };
      expect((await start("resume")).status).toBe(403);
      await expect
        .poll(() => progress("start"), { timeout: 30_000 })
        .toMatchObject({
          status: expect.stringMatching(/^(running|waiting)$/u),
          state: "preview_applying",
          revision: 4n,
        });
      expect((await start()).status).toBe(403);
      expect((await start("archive")).status).toBe(403);
      const count = (query: string) => owner.sql(query.replaceAll("$RUN", applicationRunId));
      expect(await count(forks)).toBe("1");
      expect(await count(applies)).toBe("0");
      await expect
        .poll(() => progress("resume"), { timeout: 30_000 })
        .toMatchObject({ status: "complete", state: "preview_ready", revision: 5n });
      expect(await count(forks)).toBe("1");
      expect(await count(applies)).toBe("1");
      expect(await count(promotions)).toBe("0");
      const branchState = `SELECT t.state FROM clockgrove.timelines t JOIN clockgrove.authoring_workflows w
        ON (t.tenant_id,t.world_id,t.timeline_id)=(w.tenant_id,w.world_id,w.branch_timeline_id)
        WHERE w.run_id='$RUN'`;
      expect(await count(branchState)).toBe("active");
      expect(await progress("archive")).toMatchObject({
        status: "archived",
        state: "preview_ready",
        revision: 5n,
      });
      expect(await count(branchState)).toBe("archived");
      const abandoned = decodeOpaqueId("abandoned-preview", "RunId");
      await expect
        .poll(() => progress("start", abandoned), { timeout: 30_000 })
        .toMatchObject({ state: "preview_applying" });
      await owner.withSqlClient(async (client) => {
        await client.query("SET ROLE clockgrove_runtime");
        const store = new PostgreSqlAuthoringWorkflowStore(client);
        const expire = () =>
          abandonDurablePreview({ ...f.scope, applicationRunId: abandoned }, store, () =>
            BigInt(Date.now()),
          );
        const failed = await expire();
        expect(failed).toMatchObject({
          state: "failed",
          revision: 5n,
          evidence: { reasonCode: "preview-resume-unavailable" },
        });
        expect(await expire()).toEqual(failed);
      });
      expect(await owner.sql(branchState.replaceAll("$RUN", abandoned))).toBe("archived");
      expect(await owner.sql(applies.replaceAll("$RUN", abandoned))).toBe("0");
      // A refused fork ends the instance at once: every retry would only replay the recorded refusal.
      const refused = decodeOpaqueId("refused-preview", "RunId");
      await owner.withSqlClient(async (holder) => {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT partition_id FROM clockgrove.timeline_partitions WHERE timeline_id = $1 FOR UPDATE",
          [f.scope.timelineId],
        );
        await expect
          .poll(() => progress("start", refused), { timeout: 30_000 })
          .toMatchObject({ status: "errored", state: "preview_creating", revision: 3n });
        await holder.query("ROLLBACK");
      });
      expect(
        await owner.sql(`SELECT decision.reason_code FROM clockgrove.command_receipts receipt
          JOIN clockgrove.authority_decisions decision USING (tenant_id, authority_decision_id)
          WHERE receipt.command_id LIKE '%refused-preview%' AND receipt.status = 'rejected'`),
      ).toBe("fork_barrier_timeout");
      const effects: Record<string, string> = {
        validating: "validate",
        preview_creating: "fork",
        preview_applying: "apply",
        preview_ready: "compare",
        rebasing: "rebase",
        promoting: "promote",
      };
      const seen: string[] = [];
      for (const state of nonterminalAuthoringStates) {
        expect(f.snapshot.state).toBe(state);
        seen.push(state);
        if (effects[state]) {
          const failed = await f.raw("interrupt", { effect: effects[state] });
          expect(failed.status, JSON.stringify(failed.body)).toBe(500);
          expect(
            await f.truth(
              "SELECT snapshot->>'state' FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
            ),
          ).toBe(state);
        }
        const persisted = await f.truth(
          "SELECT snapshot::text FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
        );
        await owner.replace(true);
        expect(
          await f.truth(
            "SELECT snapshot::text FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
          ),
        ).toBe(persisted);
        if (state.endsWith("_wait")) {
          expect(await f.call("step")).toEqual(f.snapshot);
          await f.decision();
        }
        await f.step();
        if (f.snapshot.evidence.branchTimelineId) expect(await f.truth(forks)).toBe("1");
        if (f.snapshot.evidence.previewReceipts) expect(await f.truth(applies)).toBe("1");
        if (f.snapshot.evidence.promotionReceipts) expect(await f.truth(promotions)).toBe("1");
      }
      expect(seen).toEqual([
        "requested",
        "compiling",
        "clarification_wait",
        "validating",
        "preview_creating",
        "preview_applying",
        "preview_ready",
        "review_wait",
        "rebasing",
        "promotion_wait",
        "promoting",
      ]);
      expect(f.snapshot.state).toBe("completed");
      expect(
        await f.truth(
          "SELECT fork_request_id FROM clockgrove.fork_manifests WHERE fork_request_id LIKE '$RUN:%:preview_creating'",
        ),
      ).toBe("recover-all-states:4:preview_creating");
      expect(
        await f.truth(
          "SELECT promotion_id FROM clockgrove.promotions WHERE promotion_id LIKE '$RUN:%:promoting'",
        ),
      ).toBe("recover-all-states:10:promoting");
      expect(
        JSON.parse(
          await f.truth(
            "SELECT jsonb_agg(command_id ORDER BY ordinal) FROM clockgrove.changeset_applications WHERE changeset_id='$RUN'",
          ),
        ),
      ).toEqual(f.snapshot.evidence.previewReceipts);
      expect(
        await f.truth(
          "SELECT step_id FROM clockgrove.authoring_workflow_transitions WHERE run_id='$RUN' AND event->>'type'='preview_applied'",
        ),
      ).toBe("recover-all-states:5:preview_applying");
      expect(await f.call("step")).toEqual(f.snapshot);
      expect(await f.truth(forks)).toBe("1");
      expect(await f.truth(applies)).toBe("1");
      expect(await f.truth(promotions)).toBe("1");
      expect(
        await f.truth(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE status='committed' AND command_id LIKE 'trusted:promotion:%'",
        ),
      ).toBe("1");
    },
    { modelRoutes: false },
  );
}, 60_000);
