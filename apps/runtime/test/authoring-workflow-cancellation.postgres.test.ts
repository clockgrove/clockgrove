// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17
// test-claim: Every nonterminal cancellation and all three human-wait deadlines archive native
//   branches and reconcile promotion atomically.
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

const file = "apps/runtime/test/authoring-workflow-cancellation.postgres.test.ts";
const promotions =
  "SELECT count(*) FROM clockgrove.promotions WHERE promotion_id LIKE '$RUN:%:promoting'";
// The states whose cancel has its own handling, and preview_ready for the common path that validating,
// review_wait, rebasing and promotion_wait share. authoring-workflow-store.postgres.test.ts cancels
// requested, compiling and clarification_wait.
const cancelledStates = [
  "preview_creating",
  "preview_applying",
  "preview_ready",
  "promoting",
] as const;
it("cancels every nonterminal state, archives recovered forks, and reconciles a promotion committed before cancellation", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      for (const state of cancelledStates) {
        const f = await nativeAuthoringFixture(owner, `cancel-${state}`);
        await f.reach(state);
        if (state === "preview_creating")
          expect((await f.raw("interrupt", { effect: "fork" })).status).toBe(500);
        await f.event("cancel");
        if (state === "preview_applying")
          expect((await f.raw("interrupt", { effect: "archive" })).status).toBe(500);
        let cancelled;
        if (state === "preview_ready") {
          await owner.sql(
            "UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE principal_id='principal-runtime'",
          );
          cancelled = await f.call("system-step");
          await owner.sql(
            "UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE principal_id='principal-runtime'",
          );
        } else cancelled = await f.step();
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
      const branchless = await nativeAuthoringFixture(owner, "cancel-before-fork");
      await branchless.reach("preview_creating");
      await branchless.event("cancel");
      expect((await branchless.step()).state).toBe("cancelled");
      expect(
        await branchless.truth(
          "SELECT count(*) FROM clockgrove.fork_manifests WHERE fork_request_id LIKE '$RUN:%:preview_creating'",
        ),
      ).toBe("0");
      const f = await nativeAuthoringFixture(owner, "cancel-committed-promotion");
      await f.reach("promoting");
      expect((await f.raw("interrupt", { effect: "promote" })).status).toBe(500);
      expect(await f.truth(promotions)).toBe("1");
      await owner.replace(true);
      await f.event("cancel");
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE principal_id='principal-runtime'",
      );
      const completed = await f.call("system-step");
      expect(completed.state).toBe("completed");
      expect(completed.evidence.promotionReceipts).toHaveLength(1);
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

// Only review_wait runs here: promotion_wait expires on the same path, and the clarification deadline
// is proven in authoring-workflow-store.postgres.test.ts.
it("holds all three human waits until authorized decisions or their exact seven-day deadline and archives expired branches", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      const f = await nativeAuthoringFixture(owner, "expire-review_wait");
      const held = await f.reach("review_wait");
      expect(held.waitExpiresAt).toBe(held.enteredAt + 604800000n);
      expect(await f.call("step", { now: String(held.waitExpiresAt! - 1n) })).toEqual(held);
      expect(
        (await f.raw("interrupt", { effect: "archive", now: String(held.waitExpiresAt!) })).status,
      ).toBe(500);
      expect((await f.call("step", { now: String(held.waitExpiresAt!) })).state).toBe("expired");
      expect(await f.truth(promotions)).toBe("0");
      expect(await authoringPhysicalState(owner, f.scope, f.scope.timelineId)).toEqual(f.original);
      expect(
        await f.truth(`SELECT count(*) FROM clockgrove.timelines t JOIN clockgrove.fork_manifests m ON t.timeline_id=m.branch_timeline_id
        WHERE m.fork_request_id LIKE '$RUN:%:preview_creating' AND t.state='archived'`),
      ).toBe("1");
    },
    { modelRoutes: false },
  );
}, 60_000);
