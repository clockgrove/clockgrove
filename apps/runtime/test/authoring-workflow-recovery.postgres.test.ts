import { expect, it } from "vitest";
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
