import { AsyncLocalStorage } from "node:async_hooks";

import {
  applyNodeDelta,
  type CanonicalNode,
  type EncodedUtilityInput,
  isCapturedAs,
  nodeDelta,
} from "@clockgrove/application";

import type { PartitionCognitionKey } from "./postgres-partition-cognition.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";

// What a routine decision was scored on (`clockgrove.decision_utility_inputs`) is much what the one
// before it was. A row holds the whole capture, or names a committed one and holds how it differs.

/**
 * The most differences between a capture and the whole one it goes back to. Decision (issue 2297):
 * 256, where whole captures are under one part in a hundred of what writing each whole would send.
 */
const MAX_CHAIN = 256;

/** How many places' last captures a process remembers. Decision: 8, more than one owner serves. */
const REMEMBERED_PLACES = 8;

interface CaptureAddress {
  readonly commandId: string;
  readonly draftIndex: number;
}

/** A committed capture the next one may be written against. */
interface LastCapture extends CaptureAddress {
  readonly hash: string;
  /** Its whole node, as JSON text: far smaller than the node, and read once a command. */
  readonly text: string;
  /** Differences since the whole capture its chain starts from, their length, and that one's. */
  readonly links: number;
  readonly linked: number;
  readonly whole: number;
}

/** One row to write, as the statements that insert it read it. */
export interface CaptureRow {
  readonly command_id: string;
  readonly draft_index: number;
  readonly hash: string;
  /** JSON text: the whole node, or a `NodeDelta` from the prior capture's. */
  readonly document: string;
  readonly prior?: CaptureAddress;
  /** Differences back to a whole capture: 0 for one. The prior capture must be there with one less. */
  readonly links: number;
  /** Of a prior capture written by an earlier statement: what it must still be there as. */
  readonly priorHash?: string;
}

/** The last committed capture of each place, by `placeOf`. */
export type CaptureMemory = Map<string, LastCapture>;

/**
 * This process's. A row is written against one only where the database holds it with this hash and these
 * links: another database may hold the same capture further along a chain.
 */
const remembered: CaptureMemory = new Map();

/** The memory of the place journal a writer runs under, whichever journal does the writing. */
const following = new AsyncLocalStorage<CaptureMemory>();

/** Runs `write` with every capture it writes following on from `own`, and remembered there. */
export const followingCaptures = <T>(own: CaptureMemory, write: () => Promise<T>): Promise<T> =>
  following.run(own, write);

const placeOf = ({ tenantId, timelineId, partitionId }: PartitionCognitionKey): string =>
  JSON.stringify([tenantId, timelineId, partitionId]);

/** Forgets the place's last capture, and its writer's `own`: the next is written whole. */
export function forgetCapture(key: PartitionCognitionKey, own = following.getStore()): void {
  own?.delete(placeOf(key));
  remembered.delete(placeOf(key));
}

/**
 * The rows of `commands`' captures, in order, each written against the one before it and the first
 * against the last one committed here. `committed` is for once they are: the next follow on from them.
 * A writer that keeps its `own` memory follows that first: what another wrote may be in another database.
 */
export function chainCaptures(
  key: PartitionCognitionKey,
  commands: Iterable<{
    readonly commandId: string;
    readonly captures: readonly EncodedUtilityInput[];
  }>,
  own = following.getStore(),
): { readonly rows: readonly CaptureRow[]; readonly committed: () => void } {
  const place = placeOf(key);
  const rows: CaptureRow[] = [];
  let last = own?.get(place) ?? remembered.get(place);
  let node: CanonicalNode | undefined;
  for (const { commandId, captures } of commands)
    for (const [draftIndex, { document, hash }] of captures.entries()) {
      const row = { command_id: commandId, draft_index: draftIndex, hash };
      const delta =
        last === undefined || last.links >= MAX_CHAIN
          ? undefined
          : JSON.stringify(nodeDelta(node ?? (JSON.parse(last.text) as CanonicalNode), document));
      // Once its differences outweigh the whole capture they follow, another costs no more.
      if (last === undefined || delta === undefined || last.linked + delta.length > last.whole) {
        const text = JSON.stringify(document);
        rows.push({ ...row, document: text, links: 0 });
        last = { commandId, draftIndex, hash, text, links: 0, linked: 0, whole: text.length };
      } else {
        const prior = { commandId: last.commandId, draftIndex: last.draftIndex };
        const [links, linked] = [last.links + 1, last.linked + delta.length];
        rows.push({
          ...row,
          document: delta,
          prior,
          links,
          ...(rows.length === 0 ? { priorHash: last.hash } : {}),
        });
        last = { ...last, commandId, draftIndex, hash, links, linked };
      }
      node = document;
    }
  return {
    rows,
    committed: () => {
      if (last === undefined || node === undefined) return;
      const latest = { ...last, text: JSON.stringify(node) };
      for (const memory of own ? [own, remembered] : [remembered]) {
        memory.delete(place);
        memory.set(place, latest);
        for (const oldest of memory.keys()) {
          if (memory.size <= REMEMBERED_PLACES) break;
          memory.delete(oldest);
        }
      }
    },
  };
}

/** The rows as one JSON array, for `json_to_recordset`; `owned` is what else each row says. */
export const captureRowsJson = (
  rows: readonly CaptureRow[],
  owned: (row: CaptureRow) => Readonly<Record<string, unknown>> = () => ({}),
): string =>
  `[${rows
    .map((row) => {
      const { document, prior, priorHash, ...rest } = row;
      const fields = {
        ...owned(row),
        ...rest,
        prior_command_id: prior?.commandId,
        prior_draft_index: prior?.draftIndex,
        prior_hash: priorHash,
      };
      // The document is JSON text already, and goes in as it is.
      return `${JSON.stringify(fields).slice(0, -1)},"document":${document}}`;
    })
    .join(",")}]`;

/**
 * The node of one recorded capture, rebuilt from the row and those it goes back to, in the caller's
 * open transaction under its ceiling. `undefined` when the record does not give back exactly what
 * was captured. A row recorded before captures were written as differences holds the whole node.
 */
export async function readUtilityInput(
  client: PostgreSqlClient,
  key: PartitionCognitionKey & CaptureAddress,
): Promise<CanonicalNode | undefined> {
  const { rows } = await client.query(
    `WITH RECURSIVE chain AS (
       SELECT document, input_hash, prior_command_id, prior_draft_index, 0 AS back
         FROM clockgrove.decision_utility_inputs
        WHERE (tenant_id,timeline_id,partition_id,command_id,draft_index)=($1,$2,$3,$4,$5)
       UNION ALL
       SELECT prior.*, chain.back+1
         FROM chain CROSS JOIN LATERAL (
           -- One key at a time, whatever the planner thinks the table holds.
           SELECT document, input_hash, prior_command_id, prior_draft_index
             FROM clockgrove.decision_utility_inputs
            WHERE (tenant_id,timeline_id,partition_id,command_id,draft_index)
                 =($1,$2,$3,chain.prior_command_id,chain.prior_draft_index)
            LIMIT 1
         ) prior
        WHERE chain.back < $6
     ) SELECT document, input_hash, prior_command_id IS NULL AS whole FROM chain ORDER BY back DESC`,
    [key.tenantId, key.timelineId, key.partitionId, key.commandId, key.draftIndex, MAX_CHAIN],
  );
  const chain = rows as readonly { document: unknown; input_hash: string; whole: boolean }[];
  const [first, ...links] = chain;
  if (!first?.whole || !Array.isArray(first.document)) return undefined;
  try {
    const node = links.reduce<CanonicalNode>(
      (before, { document }) => applyNodeDelta(before, document),
      first.document,
    );
    return isCapturedAs(node, chain.at(-1)!.input_hash) ? node : undefined;
  } catch {
    return undefined;
  }
}
