// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: the rows release splits a stored world into the rows the application writes, and refuses a document its hash does not match
import {
  decodePartitionState,
  decodeStateRows,
  type EncodedPartitionState,
  encodeCanonicalNode,
  encodePartitionState,
  encodeSnapshotState,
  type PartitionStateDocument,
} from "@clockgrove/application";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { installReleasedSchema } from "../../../scripts/database/verify-releases.mjs";
import { rowsRelease } from "./stored-state.js";
import type { DatabaseFixture } from "./world-fixture.js";

database.needsOwnDatabaseServer("installs a released schema");

// JavaScript puts U+10FFFF and U+10000 (surrogate pairs) before U+E000; code points order otherwise.
const WIDE = "\u{10FFFF}\u{10000}";
const PRIVATE_USE = "\uE000";

/** The codec does not interpret the state, so a small stand-in carries every string that matters. */
function document(partitionId: string, channels: readonly string[]): PartitionStateDocument {
  return {
    state: {
      schemaVersion: 1,
      partitionId,
      revision: 7n,
      simulationTime: 120_000n,
      entities: [`${WIDE}.actor`, `${PRIVATE_USE}.actor`].map((objectId) => ({
        objectId,
        name: 'quote " slash \\ controls \u0001\b\t\n\u001f\u007f separator \u2028 é',
      })),
      surfaces: {
        zones: [],
        carried: channels.map((channel) => ({ objectId: "actor", channel, amount: 1 })),
      },
    },
    schedules: [],
    randomState: '[1,["array",[]]]',
  } as unknown as PartitionStateDocument;
}

const text = (value: unknown) =>
  `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;

it("splits each stored world as the application does, and stops at a changed document", async () => {
  const { version, sql: upgrade } = rowsRelease();
  const documents = [
    document("ascending", [WIDE, PRIVATE_USE]),
    document("ordered", [PRIVATE_USE, WIDE]),
  ];
  await database.withDisposableDatabase(async ({ tools, environment }: DatabaseFixture) => {
    await installReleasedSchema(tools, environment, version - 1);
    const query = (sql: string): Promise<string> =>
      database.psqlQuery(tools, environment, sql, { viaStdin: true });
    // The states stand alone, without the world, timeline and partition rows their keys refer to.
    const apply = () =>
      query(`BEGIN;
        SET LOCAL session_replication_role = replica;
        SET LOCAL ROLE clockgrove_migrator;
        ${upgrade}
        COMMIT;`);
    for (const each of documents) {
      const current = encodePartitionState(each);
      const stored = encodeSnapshotState(each, current);
      await query(`SET session_replication_role = replica;
        INSERT INTO clockgrove.partition_states (tenant_id, world_id, timeline_id, partition_id,
          space_id, revision, covered_head_sequence, simulation_time, document_version, document,
          document_hash, state_hash)
        VALUES ('tenant', 'world', 'timeline', ${text(each.state.partitionId)}, 'space', 7, 7,
          120000, 2, ${text(stored.document)}, '${stored.documentHash}', '${current.stateHash}')`);
    }

    // The state hash leaves the random state out, so only the document's own hash shows this change.
    const ordered = encodeSnapshotState(documents[1]!, encodePartitionState(documents[1]!));
    const put = (node: unknown) =>
      query(`UPDATE clockgrove.partition_states SET document = ${text(node)}
        WHERE partition_id = 'ordered'`);
    const other = JSON.stringify(ordered.document).replace(
      JSON.stringify(encodeCanonicalNode(documents[1]!.randomState)),
      JSON.stringify(encodeCanonicalNode('[1,["array",[["null"]]]]')),
    );
    expect(other).not.toBe(JSON.stringify(ordered.document));
    await put(JSON.parse(other));
    await expect(apply()).rejects.toThrow(/does not match its document hash/u);
    const versions = await query(
      "SELECT DISTINCT document_version FROM clockgrove.partition_states",
    );
    expect(versions.trim()).toBe("2");

    await put(ordered.document);
    await apply();
    for (const each of documents) {
      const expected = encodePartitionState(each);
      // As hex, because psql leaves U+10FFFF out of the text it prints.
      const bytes = await query(`SELECT encode(convert_to(jsonb_build_object('document', document,
            'documentHash', document_hash, 'stateHash', state_hash, 'documentVersion', document_version,
            'rows', clockgrove.read_partition_rows(tenant_id, timeline_id, partition_id))::text, 'UTF8'), 'hex')
          FROM clockgrove.partition_states WHERE partition_id = ${text(each.state.partitionId)}`);
      const { rows, ...row } = JSON.parse(
        Buffer.from(bytes.trim(), "hex").toString("utf8"),
      ) as Pick<EncodedPartitionState, "document"> & { rows: unknown };
      const migrated = { ...expected, ...row, rows: decodeStateRows(rows) };
      expect(migrated).toEqual(expected);
      expect(decodePartitionState(migrated)).toEqual(each);
    }
  });
}, 60_000);
