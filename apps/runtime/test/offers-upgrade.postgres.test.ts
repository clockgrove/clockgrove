// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: the release that made offers lapse gives each open offer of a stored world a day from
//   when it was made, on its own timeline or the one that was forked from, with the document, hashes
//   and next deadline its own commands would write, and still wakes the world for its materials
import { readdirSync, readFileSync } from "node:fs";
import { encodePartitionState } from "@clockgrove/application";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { decodeStored, replaceStoredState, storedState } from "./stored-state.js";
import { visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

const migrations = new URL("../../../db/migrations/", import.meta.url);
const release = readdirSync(migrations).find((name) => name.endsWith("-offers-lapse.sql"))!;
const upgrade = readFileSync(new URL(release, migrations), "utf8");

it("gives a stored world's open offers their deadlines", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, target } = await visitorFixture(fixture, "dark");
    await submit("join");
    const read = async () =>
      JSON.parse(
        await sql(`SELECT jsonb_build_object('stored', ${storedState()}, 'documentHash', document_hash,
          'stateHash', state_hash, 'due', next_process_due_at) FROM clockgrove.partition_states`),
      );
    // The lamp's exposure to water would come due before any offer.
    const {
      state: { elements: _lamp, ...state },
      randomState,
    } = decodeStored((await read()).stored);
    const offer = (tradeId: string) => ({
      ...{ tradeId, personaId: "ada", toPersonaId: "ben", receiveObjectId: "hands" },
      give: { objectId: "logs", kind: "log", quantity: 1 },
      want: { objectId: "coins", kind: "coin", quantity: 1 },
    });
    const holding = (deadline: object, more: object = {}) =>
      encodePartitionState({
        state: {
          ...state,
          ...more,
          trades: ["a", "food"].map((id, at) => ({
            ...offer(id),
            ...(Array.isArray(deadline) ? { deadline: deadline[at] } : deadline),
          })),
        } as unknown as WorldState,
        schedules: [],
        randomState,
      });
    const partition = await sql("SELECT partition_id FROM clockgrove.partition_states");
    // This release first knows the event's type, which a new database has from the start.
    const apply = () =>
      psqlQuery(
        fixture.tools,
        fixture.environment,
        `BEGIN; DELETE FROM clockgrove.event_type_uses WHERE event_type='trade.lapsed'; ${upgrade} COMMIT;`,
        { viaStdin: true },
      );
    // The function it replaces refuses an offer without a deadline, so the trigger waits for it.
    const stored = replaceStoredState(partition, holding({}));
    await sql(`SET session_replication_role=replica; ${stored}`);
    await apply();
    const deadline = state.simulationTime + 86_400_000n;
    const kept = holding({ deadline });
    expect(await read()).toMatchObject({
      stored: { document: kept.document },
      documentHash: kept.documentHash,
      stateHash: kept.stateHash,
      due: Number(deadline),
    });

    // An offer's day began with the event that made it, by its exact id: on this timeline, or before
    // the cut on the one it was forked from. What came after the cut there made another offer.
    const DAY = 86_400_000n;
    const offered = (tradeId: string, give: string) => ({
      fact: { action: "trade-offer", offer: { tradeId, give } },
    });
    const kernelEvent = encodeCanonicalNode({ payload: { tradeId: "food" } });
    const here = target.timelineId;
    const journal = [
      [here, 101, 40, "trade.offered", { kernelEvent }],
      [here, 102, 50, "visitor.commons", offered("other", "food")],
      ["elder", 3, 10, "visitor.commons", offered("a", "logs")],
      ["elder", 7, 60, "visitor.commons", offered("a", "logs")],
      ["sibling", 4, 70, "visitor.commons", offered("a", "logs")],
    ].map(([timeline_id, sequence, simulation_time, event_type, payload], at) => ({
      ...{ timeline_id, simulation_time, event_type, payload, event_id: `upgrade-${at}` },
      ...{ partition_sequence: sequence, stream_sequence: sequence, journal_position: 9_000 + at },
    }));
    const cut = { partitionHeads: [{ partitionId: partition, headSequence: "5" }] };
    await sql(`SET session_replication_role=replica;
      INSERT INTO clockgrove.events OVERRIDING SYSTEM VALUE
        SELECT made.* FROM (SELECT * FROM clockgrove.events ORDER BY journal_position LIMIT 1) AS e,
          jsonb_array_elements('${JSON.stringify(journal)}'::jsonb) AS entry,
          jsonb_populate_record(e::clockgrove.events, entry) AS made;
      INSERT INTO clockgrove.fork_manifests (tenant_id, world_id, parent_timeline_id, branch_timeline_id,
          fork_request_id, command_id, schema_version, manifest, manifest_hash, barrier_pause_ms,
          barrier_snapshot, physical_members, principal_id, authority_decision_id)
        SELECT '${target.tenantId}', '${target.worldId}', 'elder', branch, branch, 'trusted:fork:' || branch,
          1, '${JSON.stringify(cut)}', repeat('0', 64), 0, pg_current_snapshot(), '[]', 'reader', 'upgrade'
          FROM unnest(ARRAY['${here}', 'sibling']) AS branch;
      UPDATE clockgrove.partition_states SET covered_head_sequence = 102;
      ${stored}`);
    await apply();
    expect((await read()).stored.document).toEqual(holding([10n + DAY, 40n + DAY]).document);

    // The function it replaces also woke a world for its materials, which still come due first.
    const elements = {
      ...{ integratedAt: state.simulationTime, intervalMs: 60_000n, fire: false },
      ...{
        covered: [],
        water: [],
        spilled: [],
        things: { logs: { wetness: "dry", heat: "cool" } },
      },
      fuels: [{ id: "logs", sealed: [], declared: false, unburnable: false }],
    };
    await sql(replaceStoredState(partition, holding({ deadline }, { elements })));
    expect((await read()).due).toBe(Number(state.simulationTime + 60_000n));

    const wrong = replaceStoredState(partition, { ...holding({}), stateHash: "0".repeat(64) });
    await sql(`SET session_replication_role=replica; ${wrong}`);
    await expect(apply()).rejects.toThrow(/does not match its hashes/u);
  });
});
