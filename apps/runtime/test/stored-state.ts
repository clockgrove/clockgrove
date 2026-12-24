import { readdirSync, readFileSync } from "node:fs";
import {
  decodeCanonicalNode,
  decodeStateRows,
  type EncodedPartitionState,
  encodePartitionState,
  plainValue,
} from "@clockgrove/application";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { WORLD_HEADER_KEY, WORLD_HEADER_TABLE, worldValueFromRows } from "@clockgrove/kernel";
import { advanceCommand, kernelModel, type TestWorld } from "./world-fixture.js";

/**
 * The database release that split stored worlds into rows (issue 1964) and its SQL, found by the table
 * it creates.
 */
export function rowsRelease(): { version: number; sql: string } {
  const directory = new URL("../../../db/migrations/", import.meta.url);
  const found = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => ({
      version: Number.parseInt(name, 10),
      sql: readFileSync(new URL(name, directory), "utf8"),
    }))
    .filter(({ sql }) => sql.includes("CREATE TABLE clockgrove.partition_state_rows ("));
  const [release] = found;
  if (!release || found.length > 1) throw new Error("expected one release to create the rows");
  return release;
}

/** SQL for a partition's whole stored state, its document and rows, given `partition_states`' name. */
export const storedState = (states = "partition_states") =>
  `jsonb_build_object('document', ${states}.document, 'rows', clockgrove.read_partition_rows(
     ${states}.tenant_id, ${states}.timeline_id, ${states}.partition_id))`;

/** What `storedState` selected, as values and unverified. */
export function decodeStored(stored: unknown) {
  const { document, rows } = stored as { document: unknown; rows: unknown };
  const { header, randomState, schedulesHash } = plainValue(decodeCanonicalNode(document)) as {
    header: unknown;
    randomState: string;
    schedulesHash: string;
  };
  const state: WorldState = worldValueFromRows([
    [WORLD_HEADER_TABLE, WORLD_HEADER_KEY, header],
    ...decodeStateRows(rows).map(
      ({ table, key, value }) => [table, key, plainValue(decodeCanonicalNode(value))] as const,
    ),
  ]);
  return { state, randomState, schedulesHash };
}

/** SQL that replaces a partition's stored state, for a test that makes a state no act leads to. */
export function replaceStoredState(partitionId: string, stored: EncodedPartitionState): string {
  const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const rows = stored.rows.map(({ table, key, value }) => [table, key, value]);
  const partition = `partition_id = ${text(partitionId)}`;
  return `DELETE FROM clockgrove.partition_state_rows WHERE ${partition};
    INSERT INTO clockgrove.partition_state_rows
    SELECT tenant_id, timeline_id, partition_id, entry->>0, entry->>1, entry->2
      FROM clockgrove.partition_states, jsonb_array_elements(${text(JSON.stringify(rows))}::jsonb) AS entry
     WHERE ${partition};
    UPDATE clockgrove.partition_states
       SET document = ${text(JSON.stringify(stored.document))}::jsonb,
           document_hash = '${stored.documentHash}', state_hash = '${stored.stateHash}'
     WHERE ${partition};`;
}

export const LAMP = "beacon.lamp";

/**
 * The fixture world with its lamp movable and things far from it added until it holds `size`, laid
 * out again by `arrange` if given.
 */
export function grownWorld(
  world: TestWorld,
  size: number,
  arrange = (entities: readonly WorldEntity[]) => entities,
) {
  const { state: born, schedules, random } = kernelModel(world);
  const lamp = {
    ...born.entities.find((entity) => entity.objectId === LAMP)!,
    physics: { movable: true, mass: 5, material: "brass", shape: "box", breakable: false },
  } as WorldEntity;
  const far = Array.from(
    { length: size - born.entities.length },
    (_, index) =>
      ({
        ...lamp,
        objectId: `far.${String(index).padStart(5, "0")}`,
        spaceId: "beacon.store",
        pose: { ...lamp.pose, frameId: "beacon.store" },
      }) as WorldEntity,
  );
  const state: WorldState = {
    ...born,
    entities: arrange([...born.entities.map((e) => (e.objectId === LAMP ? lamp : e)), ...far]),
  };
  return { state, stored: encodePartitionState({ state, schedules, randomState: random }) };
}

/** `principal` settling the lamp at `x`, against the partition at `revision`. */
export function settleLamp(
  world: TestWorld,
  principal: string,
  id: string,
  x: string,
  revision: bigint,
) {
  const base = advanceCommand(world, id, 0n, revision);
  return {
    ...base,
    type: "object.move_within_space",
    attribution: { ...base.attribution, principalId: principal, effectiveActorId: principal },
    payload: {
      schemaVersion: 1,
      objectId: LAMP,
      pose: { frameId: "frame-hall", frameVersion: 1, coordinates: [x, "100"] },
    },
  } as typeof base;
}
