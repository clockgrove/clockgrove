// test-tier: 0
// test-seconds: 4
// test-claim: the release that made visitors world state writes a stored world the rows and hashes its
//   own commands wrote, whichever form of state hash it carried, and refuses a changed one

import { readdirSync, readFileSync } from "node:fs";
import {
  encodePartitionState,
  legacyWorldStateHash,
  previousWorldStateHash,
  VISITOR_SENSE,
} from "@clockgrove/application";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { decodeStored, replaceStoredState, storedState } from "./stored-state.js";
import { visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

const migrations = new URL("../../../db/migrations/", import.meta.url);
const release = readdirSync(migrations).find((name) =>
  name.endsWith("-hold-visitors-in-the-world.sql"),
)!;
const upgrade = readFileSync(new URL(release, migrations), "utf8");

/** The state as the release before held it: nothing in it says what visitors did. */
function forgetVisitors({ visitors: _, ...state }: WorldState): WorldState {
  const entities = state.entities.map(({ heldBy: _held, burning: _lit, ...thing }) => thing);
  return { ...state, entities };
}

it("gives a stored world the visitors its journal tells of", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, identity } = await visitorFixture(fixture, "dark");
    const sense = (kind: string, target?: string) => ({
      action: { kind, ...(target && { target }) },
    });
    const carry = async (key: string, action: object) =>
      submit(key, action, BigInt(await sql("SELECT revision FROM clockgrove.partition_states")));
    await submit("join");
    await submit("hear", sense("listen"), null, identity, VISITOR_SENSE);
    await submit("light", sense("light", "beacon.hammer"), null, identity, VISITOR_SENSE);
    await carry("take", { kind: "pickup", objectId: "beacon.hammer" });
    await submit("north", "north");
    await submit("south", "south");
    await submit("again", "north");
    await carry("glass", { kind: "drop", objectId: "beacon.hammer" });
    await carry("retake", { kind: "pickup", objectId: "beacon.hammer" });

    const columns = `jsonb_build_object('stored', ${storedState()}, 'documentHash', document_hash,
      'stateHash', state_hash)`;
    const read = async () =>
      JSON.parse(await sql(`SELECT ${columns} FROM clockgrove.partition_states`));
    const written = await read();
    const { state, randomState } = decodeStored(written.stored);
    expect(state.visitors).toHaveLength(1);
    const partition = await sql("SELECT partition_id FROM clockgrove.partition_states");
    const before = forgetVisitors(state);
    const old = encodePartitionState({ state: before, schedules: [], randomState });
    const kept = encodePartitionState({ state, schedules: [], randomState });
    const apply = () =>
      psqlQuery(fixture.tools, fixture.environment, `BEGIN; ${upgrade} COMMIT;`, {
        viaStdin: true,
      });
    for (const stateHash of [
      old.stateHash,
      previousWorldStateHash(before),
      legacyWorldStateHash(before),
    ]) {
      await sql(replaceStoredState(partition, { ...old, stateHash }));
      await apply();
      expect(await read()).toEqual({
        stored: { document: kept.document, rows: written.stored.rows },
        documentHash: kept.documentHash,
        stateHash: written.stateHash,
      });
    }

    const changed = { ...old, stateHash: "0".repeat(64) };
    await sql(replaceStoredState(partition, changed));
    await expect(apply()).rejects.toThrow(/does not match its hashes/u);
  });
});
