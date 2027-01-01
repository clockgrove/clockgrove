import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { ContractDecodeError } from "@clockgrove/contracts";
import {
  authorizedRead,
  type PostgreSqlClient,
  scenePositionSql,
  withClientTransaction,
} from "@clockgrove/persistence";
import { playerAssists } from "./player-assists.js";
import type { RuntimeScope } from "./types.js";

export type HistoryRequest =
  | { assists: boolean | "read" }
  | {
      save: {
        id: string;
        kind: string;
        operands: Record<string, unknown> | undefined;
        outcome: Record<string, unknown>;
      };
    }
  | { refusalId: string }
  | { recent: number; beforeAct?: string }
  | { last: true };

/** What a request asks of its player's kept play. Only the in-process play adapter may save there. */
export const historyRequests = new WeakMap<Request, HistoryRequest>();

const MAX_RECENT_ACTS = 50;

/** The one read or change of their own play that a player's app may ask for beside the scope. */
export function decodeHistoryRequest(asked: Record<string, unknown>): HistoryRequest | undefined {
  const { assists, recent, beforeAct, refusalId } = asked;
  const given = [assists, recent, refusalId].filter((value) => value !== undefined).length;
  if (!given && beforeAct === undefined) return undefined;
  if (given !== 1 || (beforeAct !== undefined && recent === undefined))
    throw new ContractDecodeError("context", "expected assists, recent or refusalId alone");
  if (assists !== undefined) {
    if (typeof assists !== "boolean" && assists !== "read")
      throw new ContractDecodeError("context.assists", 'expected a boolean or "read"');
    return { assists };
  }
  const id = (value: unknown, field: string) => {
    if (typeof value !== "string" || !value.trim() || value.length > 256)
      throw new ContractDecodeError(`context.${field}`, "expected 1 to 256 characters");
    return value;
  };
  if (refusalId !== undefined) return { refusalId: id(refusalId, "refusalId") };
  if (!Number.isInteger(recent) || Number(recent) < 1 || Number(recent) > MAX_RECENT_ACTS)
    throw new ContractDecodeError("context.recent", `expected 1 to ${MAX_RECENT_ACTS}`);
  return {
    recent: Number(recent),
    ...(beforeAct !== undefined && { beforeAct: id(beforeAct, "beforeAct") }),
  };
}

export const deletionReads = new WeakSet<Request>();
// A place can redirect the read to the home partition, copying its context along the way.
export const deletionReceipt = Symbol("deletion receipt");

/** A refusal before command submission has no physical write. Save its private
 * explanation at the same feed position as the standalone history path. */
export async function saveRefusal(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  request: Extract<HistoryRequest, { save: unknown }>["save"],
  partitionId: string,
  personaId: string,
  membership: string,
) {
  const { id, kind, operands, outcome } = request;
  await authorizedRead(
    client,
    authorization,
    `SELECT caller.tenant, clockgrove.runtime_principal_id() AS principal, position.sequence
      FROM (${scenePositionSql("$1", "$2", "$3", "$4", "$5", "$6")}) position`,
    [
      scope.worldId,
      scope.timelineId,
      partitionId,
      scope.spaceId,
      personaId,
      membership,
      id,
      JSON.stringify({ kind, operands, outcome }),
    ],
    (read) => `INSERT INTO clockgrove.player_history
      (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
      SELECT tenant,$1,$2,principal,$7,$3,coalesce(sequence::bigint,0),$8::jsonb
      FROM (${read}) position ON CONFLICT DO NOTHING`,
  );
  return { recorded: true };
}

export async function playerHistory(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  request: HistoryRequest,
  position: { partitionId: string; sequence: bigint },
) {
  return withClientTransaction(client, { authorization }, async () => {
    if ("assists" in request)
      return {
        assists: await playerAssists(
          client,
          scope,
          request.assists === "read" ? undefined : request.assists,
        ),
      };
    const destination = [scope.worldId, scope.timelineId];
    if ("save" in request) {
      const { id, kind, operands, outcome } = request.save;
      await client.query(
        `INSERT INTO clockgrove.player_history
         (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
         VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),$3,$4,$5,$6)
         ON CONFLICT DO NOTHING`,
        [
          ...destination,
          id,
          position.partitionId,
          position.sequence.toString(),
          JSON.stringify({ kind, operands, outcome }),
        ],
      );
      return { recorded: true };
    }
    const owner = `tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
      AND principal_id=clockgrove.runtime_principal_id()`;
    const page = "recent" in request;
    const lookup = "refusalId" in request;
    const limit = page ? request.recent : 1;
    const before = page && request.beforeAct;
    const { rows } = await client.query(
      `SELECT act_id,summary,partition_id,through_sequence::text FROM clockgrove.player_history
       WHERE ${owner}
       ${lookup ? "AND act_id=$4" : before ? `AND position < (SELECT position FROM clockgrove.player_history WHERE ${owner} AND act_id=$4)` : ""}
       ORDER BY position DESC LIMIT $3`,
      [
        ...destination,
        limit + Number(page),
        ...(lookup ? [request.refusalId] : before ? [before] : []),
      ],
    );
    const acts = rows as {
      act_id: string;
      summary: { kind: string; operands?: object; outcome: { status: string } };
      partition_id: string;
      through_sequence: string;
    }[];
    if (page) {
      const items = acts.slice(0, limit).reverse();
      return {
        acts: items.map((row) => row.summary),
        ...(acts.length > limit && { earlierAct: items[0]!.act_id }),
      };
    }
    const row = acts[0];
    if (row?.summary.outcome.status !== "refused") return {};
    if (
      !lookup &&
      (row.partition_id !== position.partitionId ||
        BigInt(row.through_sequence) < position.sequence)
    )
      return {};
    return { refusal: row.summary };
  });
}
