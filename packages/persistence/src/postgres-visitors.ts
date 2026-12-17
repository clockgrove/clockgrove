import {
  AuthorizationRefusedError,
  decodeVisitorHearing,
  decodeVisitorSpeech,
  decodeVisitorTransition,
  foldVisitorTransition,
  type RuntimeAuthorizationContext,
  replayVisitorSenses,
  type VisitorHoldings,
  visitorPossession,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  type SimTimeMs,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

interface VisitorScope extends WorldPartitionScope {
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly worldMembershipId: WorldMembershipId;
}

type Route = WorldPartitionScope & { readonly spaceId: SpaceId };
type Cut = { parent: string; sequence: string };

async function parentCut(client: PostgreSqlClient, scope: Route, required = true) {
  const { rows } = await client.query(
    `SELECT parent_timeline_id AS parent, head_sequence::text AS sequence
       FROM clockgrove.public_graph_fork_cut($1,$2,$3) WHERE partition_id=$4`,
    [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
  );
  if (!required && rows.length === 0) return undefined;
  const cut = rows[0] as Cut | undefined;
  if (!cut?.parent || !cut.sequence || rows.length !== 1)
    throw new Error("missing visitor fork cut");
  return cut;
}

const lineage = `FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND partition_id=$4
      AND space_id=$5 AND (timeline_id=$3 OR (timeline_id=$6 AND partition_sequence<=$7))`;

const speakerHistory = `SELECT partition_sequence::text AS sequence, payload, payload_hash AS "payloadHash" ${lineage}
      AND principal_id=clockgrove.runtime_principal_id()
      AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9`;
const history = `${speakerHistory} AND event_type='VisitorTransition'`;

function visitorValues(scope: VisitorScope) {
  return [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.partitionId,
    scope.spaceId,
    scope.worldMembershipId,
    scope.personaId,
  ];
}

function historyValues(scope: VisitorScope, cut?: Cut) {
  const values = visitorValues(scope);
  return [...values.slice(0, 5), cut?.parent ?? null, cut?.sequence ?? null, ...values.slice(5)];
}

async function authorize(client: PostgreSqlClient, scope: VisitorScope, roles?: readonly string[]) {
  const values = visitorValues(scope);
  const result = await client.query(
    `SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND clockgrove.visitor_authorized($1,$2,$3,$4,$5,$6,$7,$8)`,
    [...values, roles ?? null],
  );
  if (result.rows.length !== 1)
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  const cut =
    (result.rows[0] as { kind: string }).kind === "branch"
      ? await parentCut(client, scope)
      : undefined;
  return {
    values: historyValues(scope, cut),
    cut,
  };
}

export async function possessionsAt(
  client: PostgreSqlClient,
  scope: Route,
  physicalBranch: boolean,
) {
  return readPossessions(
    client,
    scope,
    physicalBranch ? await parentCut(client, scope) : undefined,
  );
}

async function readPossessions(
  client: PostgreSqlClient,
  scope: Route,
  cut: Cut | undefined,
  through?: bigint,
) {
  const { rows } = await client.query(
    `SELECT DISTINCT ON (payload#>>'{action,objectId}') payload,payload_hash AS "payloadHash"
 ${lineage} AND event_type='visitor.mobility' AND payload->>'kind'<>'crossSpace'
 AND ($8::bigint IS NULL OR partition_sequence<=$8)
 ORDER BY payload#>>'{action,objectId}',partition_sequence DESC`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      cut?.parent ?? null,
      cut?.sequence ?? null,
      through?.toString() ?? null,
    ],
  );
  return (rows as { payload: unknown; payloadHash: string }[])
    .map(visitorPossession)
    .filter((p) => p !== null);
}

/** Called before the owner switch, while begin_command holds the route lock. */
export async function lockedVisitorAnchor(
  client: PostgreSqlClient,
  scope: VisitorScope,
  roles: readonly string[],
  payload: unknown,
  sensory?: { sounds: boolean },
) {
  const { values, cut } = await authorize(client, scope, roles);
  const { rows } = await client.query(
    `${history} ORDER BY partition_sequence DESC LIMIT 1`,
    values,
  );
  const visitorAnchor = rows.length === 0 ? null : decodeVisitorTransition(rows[0]).spaceId;
  const possessions = await readPossessions(client, scope, cut);
  let presentRecipient: VisitorHoldings["presentRecipient"];
  type Targeted = { recipient?: { kind: string; personaId: string } };
  const input = payload as (Targeted & { action?: Targeted }) | null;
  const recipient = input?.action?.recipient ?? input?.recipient;
  if (recipient?.kind === "persona") {
    const gift = input?.action?.recipient !== undefined;
    const identity = "principal_id, attribution->>'worldMembershipId'";
    const presence = await client.query(
      `SELECT payload,payload_hash AS "payloadHash",principal_id,attribution->>'worldMembershipId' AS membership_id FROM (
       SELECT ${gift ? "" : `DISTINCT ON (${identity})`} event_id,payload,payload_hash,principal_id,attribution ${lineage}
       AND event_type='VisitorTransition' AND attribution->>'personaId'=$10
       ORDER BY ${gift ? "partition_sequence DESC LIMIT 1" : `${identity}, partition_sequence DESC`}
    ) latest WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,$8,$9,$11,event_id)`,
      [...values, recipient.personaId, roles],
    );
    const local = presence.rows.filter(
      (row) => decodeVisitorTransition(row).spaceId === visitorAnchor,
    );
    if (local.length === 1) {
      const row = local[0] as { principal_id: unknown; membership_id: unknown };
      presentRecipient = {
        recipientPersonaId: decodeOpaqueId(recipient.personaId, "WorldPersonaId"),
        recipientPrincipalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
        recipientWorldMembershipId: decodeOpaqueId(row.membership_id, "WorldMembershipId"),
      };
    }
  }
  return {
    visitorAnchor,
    holdings: {
      possessions,
      ...(sensory ? { senses: (await readSenses(client, scope, cut)).senses } : {}),
      ...(sensory?.sounds ? { listeners: await listenersAt(client, values, roles) } : {}),
      presentPersonas: presentRecipient ? [presentRecipient.recipientPersonaId] : [],
      ...(presentRecipient ? { presentRecipient } : {}),
    },
  };
}

function authorizeReader(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
) {
  if (
    authorization.tenantId !== scope.tenantId ||
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    !authorization.privacyCeiling.allowedCategories.some((category) => category === "public_scene")
  )
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  return authorize(client, scope);
}

/** Pair the anchor with the owner's hydrated state at the same journal cut. */
export async function currentVisitorAnchor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return (await currentVisitorTransition(client, authorization, scope, through))?.spaceId ?? null;
}

async function listenersAt(
  client: PostgreSqlClient,
  values: ReturnType<typeof historyValues>,
  roles: readonly string[],
) {
  const identity = "attribution->>'personaId',principal_id,attribution->>'worldMembershipId'";
  const { rows } = await client.query(
    `SELECT payload,payload_hash AS "payloadHash",principal_id,attribution->>'worldMembershipId' AS membership,attribution->>'personaId' AS persona FROM (
        SELECT DISTINCT ON (${identity}) event_id,payload,payload_hash,principal_id,attribution ${lineage}
        AND event_type='VisitorTransition'
        ORDER BY ${identity}, partition_sequence DESC
      ) latest WHERE clockgrove.visitor_authorized($1,$2,$3,$4,$5,$8,$9,$10,event_id)
        ORDER BY ${identity}`,
    [...values, roles],
  );
  return rows.map((row) => {
    const identity = row as { principal_id: unknown; membership: unknown; persona: unknown };
    return {
      principalId: decodeOpaqueId(identity.principal_id, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(identity.membership, "WorldMembershipId"),
      personaId: decodeOpaqueId(identity.persona, "WorldPersonaId"),
      spaceId: decodeVisitorTransition(row).spaceId,
    };
  });
}

export async function physicalSenses(
  client: PostgreSqlClient,
  scope: VisitorScope,
  physicalBranch: boolean,
  roles: readonly string[],
  sounds: boolean,
) {
  const cut = physicalBranch ? await parentCut(client, scope) : undefined;
  return {
    senses: (await readSenses(client, scope, cut)).senses,
    ...(sounds ? { listeners: await listenersAt(client, historyValues(scope, cut), roles) } : {}),
  };
}

const personalHearing = `event_type='VisitorHearing' AND payload->>'personaId'=$9
  AND payload->>'principalId'=clockgrove.runtime_principal_id()
  AND payload->>'worldMembershipId'=$8`;

export function sceneVisitorHearings(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  after: bigint,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `SELECT payload,payload_hash AS "payloadHash",partition_sequence::text AS sequence,simulation_time::text AS time ${lineage}
 AND ${personalHearing} AND partition_sequence>$10 AND partition_sequence<=$11 ORDER BY partition_sequence`,
      [
        ...historyValues(scope, await parentCut(client, scope, false)),
        after.toString(),
        through.toString(),
      ],
    );
    return rows.map((row) => {
      const event = row as {
        sequence: string;
        time: string;
        payload: unknown;
        payloadHash: string;
      };
      return {
        partitionSequence: BigInt(event.sequence),
        simulationTime: BigInt(event.time) as SimTimeMs,
        hearing: decodeVisitorHearing(event),
      };
    });
  });
}

async function readSenses(
  client: PostgreSqlClient,
  scope: VisitorScope,
  cut?: Cut,
  through?: bigint,
) {
  const { rows } = await client.query(
    `SELECT event_type AS type,payload,payload_hash AS "payloadHash" ${lineage}
      AND ($10::bigint IS NULL OR partition_sequence<=$10)
      AND ((event_type='VisitorSense' AND (payload->>'kind' IN ('light','extinguish') OR
        (principal_id=clockgrove.runtime_principal_id() AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9)))
       OR (event_type='VisitorTransition' AND payload->>'kind'='moved'
        AND principal_id=clockgrove.runtime_principal_id()
        AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9)
       OR ($10::bigint IS NOT NULL AND ${personalHearing}))
      ORDER BY partition_sequence`,
    [...historyValues(scope, cut), through?.toString() ?? null],
  );
  return replayVisitorSenses(rows as Parameters<typeof replayVisitorSenses>[0], scope.personaId);
}

export function sceneVisitorSenses(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return withClientTransaction(
    client,
    { authorization },
    async () =>
      (await readSenses(client, scope, await parentCut(client, scope, false), through)).senses,
  );
}

export function currentVisitorView(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
  includeSenses = false,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values, cut } = await authorizeReader(client, authorization, scope);
    const visit = await latestTransition(client, values, through);
    return {
      anchor: visit?.spaceId ?? null,
      ...(includeSenses && visit
        ? await readSenses(client, scope, cut, through)
        : replayVisitorSenses([], scope.personaId)),
      possessions: visit ? await readPossessions(client, scope, cut, through) : [],
    };
  });
}

async function latestTransition(
  client: PostgreSqlClient,
  values: Awaited<ReturnType<typeof authorize>>["values"],
  through: bigint,
) {
  const { rows } = await client.query(
    `${history} AND partition_sequence<=$10 ORDER BY partition_sequence DESC LIMIT 1`,
    [...values, through.toString()],
  );
  return rows.length === 0 ? null : decodeVisitorTransition(rows[0]);
}

export function currentVisitorTransition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
  actorId?: string,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const visit = await latestTransition(client, values, through);
    if (!visit || !actorId) return visit;
    const { rows } = await client.query(
      `${speakerHistory} AND partition_sequence<=$10 AND event_type='visitor.mobility'
        AND payload->'witnesses' ? $11 AND payload->>'kind' IN ('pickup','drop','give')
        ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, through.toString(), actorId],
    );
    const event = rows[0] as
      | { payload: { kind: "pickup" | "drop" | "give" }; payloadHash: string }
      | undefined;
    if (event) visitorPossession(event);
    const { rows: remarks } = await client.query(
      `${speakerHistory} AND partition_sequence<=$10 AND event_type='VisitorSpeech'
        AND payload->'witnesses' ? $11 AND payload->>'kind' IN ('say','emote')
        ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, through.toString(), actorId],
    );
    const speech = remarks.length ? decodeVisitorSpeech(remarks[0]) : undefined;
    return {
      ...visit,
      ...(event && { witnessed: event.payload.kind }),
      ...(speech &&
        speech.kind !== "whisper" && {
          quote: { kind: speech.kind, text: speech.text } as const,
        }),
    };
  });
}

// Same event page size as application/partition-replay.
const REPLAY_PAGE = 2_000;

export function replayVisitorAnchor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return replayVisits(client, authorization, scope, through);
}

export async function replayVisitorRoute(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  const route = new Map<string, Set<string>>();
  await replayVisits(client, authorization, scope, through, route);
  return route;
}

function replayVisits(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
  route?: Map<string, Set<string>>,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    let anchor: SpaceId | null = null;
    let cursor = 0n;
    while (cursor < through) {
      const { rows } = await client.query(
        history +
          ` AND partition_sequence>$10 AND partition_sequence<=$11
        ORDER BY partition_sequence ASC LIMIT $12`,
        [...values, cursor.toString(), through.toString(), REPLAY_PAGE],
      );
      for (const row of rows) {
        anchor = foldVisitorTransition(anchor, row);
        const { sequence, payload } = row as {
          sequence: string;
          payload: ReturnType<typeof decodeVisitorTransition>;
        };
        if (route) {
          if (payload.kind === "moved") route.get(payload.fromSpaceId)?.add(payload.exit);
          if (!route.has(anchor)) route.set(anchor, new Set());
        }
        cursor = BigInt(sequence);
      }
      if (rows.length < REPLAY_PAGE) break;
    }
    return anchor;
  });
}

export function currentVisitorInventory(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    return (await readPossessions(client, scope, cut, through))
      .flatMap(({ holder, objectId }) =>
        holder.kind === "persona" && holder.personaId === scope.personaId ? [objectId] : [],
      )
      .sort();
  });
}

/** An observe-only scene can follow its own public transitions without exercising a command grant. */
export function sceneVisitorAnchor(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const cut = await parentCut(client, scope, false);
    const { rows } = await client.query(
      `${history} AND partition_sequence<=$10 ORDER BY partition_sequence DESC LIMIT 1`,
      [...historyValues(scope, cut), through.toString()],
    );
    return rows.length === 0 ? null : decodeVisitorTransition(rows[0]).spaceId;
  });
}

/** Match the public room snapshot even if a carry or drop has since committed. */
export function scenePossessions(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId: SpaceId },
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () =>
    readPossessions(client, scope, await parentCut(client, scope, false), through),
  );
}
