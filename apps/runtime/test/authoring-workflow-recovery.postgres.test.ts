import { expect, it } from "vitest";
import { authoringPhysicalState } from "./world-owner/authoring.js";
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

it("cancels every nonterminal state, archives recovered forks, and reconciles a promotion committed before cancellation", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      for (const state of nonterminalAuthoringStates) {
        const f = await nativeAuthoringFixture(owner, `cancel-${state}`, true);
        await f.reach(state);
        if (state === "preview_creating")
          expect((await f.raw("interrupt", { effect: "fork" })).status).toBe(500);
        await f.event("cancel");
        const cancelled = await f.step();
        expect(cancelled.state).toBe("cancelled");
        expect(await f.call("step")).toEqual(cancelled);
        expect(await f.truth(promotions)).toBe("0");
        expect(await authoringPhysicalState(owner, f.scope, f.scope.timelineId)).toEqual(
          f.original,
        );
        expect(
          await f.truth(`SELECT count(*) FROM clockgrove.timelines t JOIN clockgrove.fork_manifests m ON t.timeline_id=m.branch_timeline_id
        WHERE m.fork_request_id LIKE '$RUN:%:preview_creating' AND t.state='archived'`),
        ).toBe(nonterminalAuthoringStates.indexOf(state) >= 4 ? "1" : "0");
      }
      const f = await nativeAuthoringFixture(owner, "cancel-committed-promotion");
      await f.reach("promoting");
      expect((await f.raw("interrupt", { effect: "promote" })).status).toBe(500);
      expect(await f.truth(promotions)).toBe("1");
      await owner.replace(true);
      await f.event("cancel");
      expect((await f.step()).state).toBe("completed");
      expect(f.snapshot.evidence.promotionReceipts).toHaveLength(1);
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

it("holds all three human waits until authorized decisions or their exact seven-day deadline and archives expired branches", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      for (const state of ["clarification_wait", "review_wait", "promotion_wait"] as const) {
        const f = await nativeAuthoringFixture(owner, `expire-${state}`, true);
        const held = await f.reach(state);
        expect(held.waitExpiresAt).toBe(held.enteredAt + 604800000n);
        expect(await f.call("step", { now: String(held.waitExpiresAt! - 1n) })).toEqual(held);
        expect((await f.call("step", { now: String(held.waitExpiresAt!) })).state).toBe("expired");
        expect(await f.truth(promotions)).toBe("0");
        expect(await authoringPhysicalState(owner, f.scope, f.scope.timelineId)).toEqual(
          f.original,
        );
        expect(
          await f.truth(`SELECT count(*) FROM clockgrove.timelines t JOIN clockgrove.fork_manifests m ON t.timeline_id=m.branch_timeline_id
        WHERE m.fork_request_id LIKE '$RUN:%:preview_creating' AND t.state='archived'`),
        ).toBe(state === "clarification_wait" ? "0" : "1");
      }
    },
    { modelRoutes: false },
  );
}, 60_000);
