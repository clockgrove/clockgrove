// test-tier: 0
// test-seconds: 3
// test-claim: the release that made offers lapse gives each open offer of a stored world a day from
//   when it was made, with the document, hashes and next deadline its own commands would write,
//   and still wakes the world for its materials

import { readdirSync, readFileSync } from "node:fs";
import { encodePartitionState } from "@clockgrove/application";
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
    const { sql, submit } = await visitorFixture(fixture, "dark");
    await submit("join");
    const read = async () =>
      JSON.parse(
        await sql(`SELECT jsonb_build_object('stored', ${storedState()}, 'documentHash', document_hash,
          'stateHash', state_hash, 'due', next_process_due_at) FROM clockgrove.partition_states`),
      );
    const { state, randomState } = decodeStored((await read()).stored);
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
          trades: ["a", "b"].map((id) => ({ ...offer(id), ...deadline })),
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
