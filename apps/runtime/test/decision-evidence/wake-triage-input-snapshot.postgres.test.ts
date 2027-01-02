// test-tier: 2
// test-seconds: 14
// test-claim: Every native wake records its original bounded inputs through a fixed journal cut
//   while the full turn and report stay unchanged.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import type { WakeTriageInputSnapshot } from "@clockgrove/application";
import { expect, it } from "vitest";
import { configurePolicyWake, runTriageFixture, triageAnswer } from "../policy-wake-fixture.js";
import { isNativeWorldOwnerChild, withNativeWorldOwner } from "../world-owner/native-harness.js";

const file = "apps/runtime/test/decision-evidence/wake-triage-input-snapshot.postgres.test.ts";
const actorId = "fixture.keeper";
it("freezes each wake decision’s original features and unfiltered outcome without changing full turns", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runTriageFixture(
      file,
      [
        triageAnswer("compiled_routine"),
        triageAnswer("compiled_routine"),
        triageAnswer("full_turn"),
        { kind: "http", status: 503 },
        triageAnswer("compiled_routine", 0.4),
        triageAnswer("cant_tell"),
      ],
      6000,
    );
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { routine, post, wake } = await configurePolicyWake(owner, "Consider this wake", actorId);
    const condition = "The same wake evidence applies";
    await routine("review", "escalate", "Consider this wake", condition);
    await routine("routine-a", "noop", "Wait by the den", condition);
    const before = await owner.sql(
      "SELECT state_hash FROM clockgrove.partition_states ORDER BY partition_id",
    );
    const fields =
      "event_id, payload->>'choice' AS choice, payload->>'status' AS status, payload->>'signature' AS signature, payload->'inputSnapshot' AS snapshot";
    const read = async (cut?: string) => {
      const rows = await owner.withSqlClient((c) =>
        c.query(
          `SELECT ${fields} FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND payload->>'objectId'=$4 AND event_type='WakeTriageRecorded' AND privacy_class='operator_evidence' AND ($5::pg_snapshot IS NULL OR pg_visible_in_snapshot(transaction_id,$5::pg_snapshot)) ORDER BY transaction_id,journal_position`,
          [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, actorId, cut ?? null],
        ),
      );
      return rows.rows as {
        event_id: string;
        choice: string | null;
        status: string;
        signature: string;
        snapshot: WakeTriageInputSnapshot;
      }[];
    };
    let cutoff: string | undefined;
    let frozen: Awaited<ReturnType<typeof read>> = [];
    for (let i = 0; i < 7; i++) {
      if (i === 1) await routine("routine-b", "noop", "Consider the water dish", condition);
      await wake(`sustained-${i}`, "same native wake evidence", "review");
      if (i === 3) {
        cutoff = await owner.sql("SELECT pg_current_snapshot()::text");
        frozen = await read(cutoff);
        expect(frozen).toHaveLength(4);
      }
    }
    const observed = await read();
    const pairs = observed.map(({ choice, status }) => [choice, status]);
    expect(pairs).toEqual([
      ["compiled_routine", "picked"],
      ["compiled_routine", "picked"],
      ["full_turn", "picked"],
      [null, "failed"],
      ["compiled_routine", "low-confidence"],
      ["cant_tell", "cant-tell"],
      [null, "over-budget"],
    ]);
    expect(await read(cutoff)).toEqual(frozen);
    expect(new Set(observed.map((r) => r.event_id)).size).toBe(7);
    const captured = (
      await owner.request("/actor-agent", { op: "triage-requests", scope: owner.scope, actorId })
    ).body as { state: string; options: Record<string, string> }[];
    expect(captured).toHaveLength(6);
    for (const [index, request] of captured.entries()) {
      const menu = JSON.parse(request.state.split("exists):\n")[1]!.split("\nWake input")[0]!) as {
        id: string;
      }[];
      expect(menu.map(({ id }) => id)).toEqual(
        index === 0 ? ["routine-a"] : ["routine-a", "routine-b"],
      );
      expect(Object.keys(menu[0]!).sort()).toEqual(["condition", "id", "input", "trigger"]);
      expect(Object.keys(request.options).sort()).toEqual([
        "cant_tell",
        "compiled_routine",
        "full_turn",
        "suppress",
      ]);
    }
    expect(observed[0]!.signature).toBe(observed[1]!.signature);
    const [original] = observed;
    for (const [i, row] of observed.entries()) {
      expect(row.snapshot.version).toBe(1);
      expect(row.snapshot.wakeKinds).toEqual(["heartbeat"]);
      expect(row.snapshot.turnTextHash).toMatch(/^[a-f0-9]{64}$/u);
      expect(row.snapshot.wakeEvidenceHash).toBe(original!.snapshot.wakeEvidenceHash);
      expect(row.snapshot.offeredRoutineHashes).toHaveLength(i === 0 ? 1 : 2);
      expect(row.snapshot.offeredRoutineHashes[0]).toBe(original!.snapshot.offeredRoutineHashes[0]);
      expect(new Set(row.snapshot.offeredRoutineHashes).size).toBe(
        row.snapshot.offeredRoutineHashes.length,
      );
      expect(JSON.stringify(row.snapshot)).not.toContain("routine-a");
    }
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.wake_triage WHERE input_snapshot IS DISTINCT FROM record->'inputSnapshot'",
      ),
    ).toBe("0");
    await expect(
      owner.withSqlClient((client) =>
        client.query(
          "UPDATE clockgrove.wake_triage SET input_snapshot=NULL WHERE message_id=(SELECT min(message_id) FROM clockgrove.wake_triage)",
        ),
      ),
    ).rejects.toMatchObject({ code: "CG006" });
    const report = await post("triage-report", {});
    expect(JSON.stringify(report)).not.toContain("inputSnapshot");
    const fullTurns = await owner.sql(
      "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND status='succeeded'",
    );
    expect(fullTurns).toBe("7");
    expect(
      await owner.sql("SELECT state_hash FROM clockgrove.partition_states ORDER BY partition_id"),
    ).toBe(before);
  });
}, 120000);
