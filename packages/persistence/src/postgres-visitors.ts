import {
  AuthorizationRefusedError,
  computePayloadHash,
  PartitionStateIntegrityError,
  type RuntimeAuthorizationContext,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { replayVisitorTransition, type VisitorTransition } from "@clockgrove/kernel";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

interface VisitorScope extends WorldPartitionScope {
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly worldMembershipId: WorldMembershipId;
}

const history = `SELECT partition_sequence::text AS sequence, payload, payload_hash FROM clockgrove.events
      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4
      AND space_id=$5 AND principal_id=clockgrove.runtime_principal_id()
      AND attribution->>'worldMembershipId'=$6 AND attribution->>'personaId'=$7
      AND event_type='VisitorTransition'`;

async function authorize(client: PostgreSqlClient, scope: VisitorScope) {
  const values = [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.partitionId,
    scope.spaceId,
    scope.worldMembershipId,
    scope.personaId,
  ];
  const result = await client.query(
    `SELECT 1 WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,$6,$7)`,
    values,
  );
  if (result.rows.length !== 1)
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  return values;
}

function fact(row: unknown): VisitorTransition {
  const { payload, payload_hash } = row as { payload: VisitorTransition; payload_hash: string };
  if (computePayloadHash(payload) !== payload_hash)
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  if (payload.kind === "joined") return { kind: "joined", spaceId };
  if (payload.kind === "moved" && typeof payload.exit === "string")
    return {
      kind: "moved",
      spaceId,
      exit: payload.exit,
      fromSpaceId: decodeOpaqueId(payload.fromSpaceId, "SpaceId"),
    };
  throw new PartitionStateIntegrityError("malformed-document");
}

/** Called before the owner switch, while begin_command holds the route lock. */
export async function lockedVisitorAnchor(client: PostgreSqlClient, scope: VisitorScope) {
  const values = await authorize(client, scope);
  const { rows } = await client.query(
    `${history} ORDER BY partition_sequence DESC LIMIT 1`,
    values,
  );
  return rows.length === 0 ? null : fact(rows[0]).spaceId;
}

// Same event page size as application/partition-replay.
const REPLAY_PAGE = 2_000;

export function replayVisitorAnchor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    if (
      authorization.tenantId !== scope.tenantId ||
      authorization.callerKind !== "person" ||
      authorization.authentication?.method !== "issuer-token" ||
      !authorization.privacyCeiling.allowedCategories.some(
        (category) => category === "public_scene",
      )
    )
      throw new AuthorizationRefusedError("You do not have permission to visit this world.");
    const values = await authorize(client, scope);
    let anchor: SpaceId | null = null;
    let cursor = 0n;
    while (cursor < through) {
      const { rows } = await client.query(
        history +
          ` AND partition_sequence>$8 AND partition_sequence<=$9
        ORDER BY partition_sequence ASC LIMIT $10`,
        [...values, cursor.toString(), through.toString(), REPLAY_PAGE],
      );
      for (const row of rows) {
        const next = replayVisitorTransition(anchor, fact(row));
        if (!next.ok) throw new PartitionStateIntegrityError("malformed-document");
        anchor = next.spaceId;
        cursor = BigInt((row as { sequence: string }).sequence);
      }
      if (rows.length < REPLAY_PAGE) break;
    }
    return anchor;
  });
}
