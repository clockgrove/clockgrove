import {
  type RuntimeAuthorizationContext,
  type StoredEvent,
  visitorCommandGrant,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  authorizedRead,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";
import {
  assertReader,
  authorizeReader,
  decodeBrought,
  decodeHeard,
  lineage,
  withVisitorEvidence,
} from "./postgres-visitors.js";

type VisitorScope = Parameters<typeof authorizeReader>[2];

/** Listener admission is per body, even when one player has stayed in many places.
 * Restrict private evidence in SQL to the admitted listener, as visitorHeard does. */
export async function stayListeners(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<VisitorScope, "tenantId" | "worldId" | "timelineId">,
  visits: readonly VisitorScope[],
) {
  assertReader(authorization, scope);
  if (scope.timelineId.startsWith("branch:")) throw new Error("Expected live stays");
  const key = (v: VisitorScope) =>
    JSON.stringify([v.partitionId, v.spaceId, v.worldMembershipId, v.personaId]);
  const bodies = [...new Map(visits.map((v) => [key(v), v])).values()];
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    withVisitorEvidence(client, authorization, () =>
      client.query(
        `WITH listeners AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($4) AS l(n int,part text,room text,member text,persona text)
      WHERE clockgrove.visitor_authorized($1,$2,$3,part,room,member,persona,NULL,NULL,$5))
    SELECT n,e.partition_sequence::text AS sequence,e.simulation_time::text AS "simulationTime",
      e.event_id AS "eventId", e.command_id AS "commandId",e.attribution,e.event_type AS type,e.payload,
      e.payload_hash AS "payloadHash",e.principal_id=clockgrove.runtime_principal_id()
        AND e.attribution->>'worldMembershipId'=member AND e.attribution->>'personaId'=persona AS mine
    FROM listeners LEFT JOIN clockgrove.events e ON
      (e.tenant_id,e.world_id,e.timeline_id,e.partition_id,e.space_id)=($1,$2,$3,part,room)
      AND (e.event_type='visitor.brought' OR (e.event_type='visitor.hearing'
        AND e.payload->>'principalId'=clockgrove.runtime_principal_id()
        AND e.payload->>'worldMembershipId'=member AND e.payload->>'personaId'=persona))
    ORDER BY n,e.partition_sequence`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          JSON.stringify(
            bodies.map((v, n) => ({
              n,
              part: v.partitionId,
              room: v.spaceId,
              member: v.worldMembershipId,
              persona: v.personaId,
            })),
          ),
          visitorCommandGrant("visitor.join"),
        ],
      ),
    ),
  );
  const found = new Map<
    string,
    {
      heard: ReturnType<typeof decodeHeard>[number][];
      mine: Set<string>;
      brought: ReturnType<typeof decodeBrought>;
    }
  >();
  for (const row of rows as {
    n: number;
    type: string | null;
    mine: boolean;
    payload: { objectId: string };
  }[]) {
    const body = bodies[row.n]!;
    const id = key(body);
    const item = found.get(id) ?? { heard: [], mine: new Set<string>(), brought: [] };
    if (row.type === "visitor.hearing")
      item.heard.push(...decodeHeard([row], { ...body, principalId: authorization.principalId }));
    if (row.type === "visitor.brought") {
      item.brought.push(...decodeBrought([row.payload]));
      if (row.mine) item.mine.add(row.payload.objectId);
    }
    found.set(id, item);
  }
  return (body: Parameters<typeof authorizeReader>[2]) => found.get(key(body));
}

/** A choice can precede an act with a different command id or leave no scene event at all.
 * Read the author's decision, and resolve writing only from the surviving mark. */
export function visitorAttempts(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  latest: number,
  acrossPlaces: boolean,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `WITH recent AS (
       SELECT a.words AS action, coalesce(evidence->'chosen', evidence->'interpreted') AS interpretation,
              r.committed_at, r.command_id, child.command_id AS played,
              coalesce(child.result#>>'{value,refusal,reason}', r.result#>>'{value,refusal,reason}') AS refusal
       FROM clockgrove.authority_decisions d
       JOIN clockgrove.command_receipts r USING (tenant_id, command_id, authority_decision_id)
       LEFT JOIN clockgrove.player_attempt_words a ON a.tenant_id=d.tenant_id AND a.command_id=d.command_id
       CROSS JOIN LATERAL (SELECT d.inputs->'referee' AS evidence) decision
       CROSS JOIN LATERAL (SELECT coalesce(r.referee_dispatch#>>'{route,partitionId}', evidence->>'partitionId') AS part) route
       LEFT JOIN clockgrove.command_receipts child ON evidence ? 'chosen'
         AND child.tenant_id=r.tenant_id AND child.command_id=r.command_id||':act'
         AND child.target_address->>'worldId'=$2 AND child.target_address->>'timelineId'=$3
         AND child.attribution->>'principalId'=r.attribution->>'principalId'
         AND child.attribution->>'personaId'=r.attribution->>'personaId'
       LEFT JOIN clockgrove.undo_lines u ON u.tenant_id=d.tenant_id AND u.timeline_id=d.timeline_id
       WHERE d.tenant_id=$1 AND d.world_id=$2 AND d.timeline_id=$3
         AND evidence IS NOT NULL
         -- Each of these was asked again under its own id, or never asked.
         AND coalesce(evidence#>>'{refusal,code}', '') NOT IN ('scene-changed','options-unchanged')
         AND (u.line IS NULL OR u.line=0 OR (
           NOT EXISTS (
             SELECT FROM generate_series(1, cardinality(u.out_of_play), 2) AS bounds(i)
             WHERE tstzrange(u.out_of_play[i], u.out_of_play[i+1], '[)') @> r.committed_at
                OR tstzrange(u.out_of_play[i], u.out_of_play[i+1], '[)') @> child.committed_at
           )
           AND NOT EXISTS (
             SELECT FROM clockgrove.journal_events e JOIN clockgrove.taken_back g USING (tenant_id,timeline_id,partition_id)
             WHERE e.tenant_id=$1 AND e.timeline_id=$3 AND e.command_id IN (r.command_id,child.command_id)
               AND e.partition_sequence > g.after_sequence AND e.partition_sequence <= g.through_sequence
           )))
         AND r.attribution->>'principalId'=clockgrove.runtime_principal_id()
         AND ((part=$4 AND r.routed_space_id=$5
               AND r.attribution->>'worldMembershipId'=$6 AND r.attribution->>'personaId'=$7)
           OR ($9 AND EXISTS (
             SELECT 1 FROM clockgrove.player_memberships($1,$2,$3,clockgrove.runtime_principal_id()) m
              WHERE r.attribution->>'worldMembershipId'=m.membership_id
                AND r.attribution->>'personaId'=m.persona_id
                AND clockgrove.visitor_authorized($1,$2,$3,part,
                  r.routed_space_id,m.membership_id,m.persona_id,NULL,NULL,'runtime:world-observe')
           )))
       ORDER BY r.committed_at DESC, r.command_id DESC LIMIT $8)
       SELECT recent.*, wrote.event_id IS NOT NULL AS written,
              CASE WHEN wrote.event_id IS NOT NULL THEN clockgrove.own_writing($1,$2,wrote.event_id)
                   ELSE action END AS words
       FROM recent LEFT JOIN clockgrove.events wrote ON interpretation->>'kind'='write'
         AND wrote.tenant_id=$1 AND wrote.world_id=$2 AND wrote.timeline_id=$3 AND wrote.command_id=played
         AND wrote.event_type='visitor.written' AND wrote.principal_id=clockgrove.runtime_principal_id()
       ORDER BY recent.committed_at, recent.command_id`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        scope.spaceId,
        scope.worldMembershipId,
        scope.personaId,
        latest,
        acrossPlaces && !cut,
      ],
    );
    return (
      rows as {
        words: string | null;
        interpretation: Readonly<Record<string, string | number>>;
        written: boolean;
        refusal: string | null;
      }[]
    ).map(({ words, interpretation, written, refusal }) => ({
      words,
      interpretation,
      ...(interpretation.kind === "write" &&
        (written
          ? { writing: words === null ? "gone" : "written" }
          : {
              writing: "refused",
              reason: refusal ?? "The writing did not pass the checks to be put on the thing.",
            })),
    }));
  });
}

/** Private birth opens an undo line even before the first act (open_undo_line). */
export function keepsNotebook(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly tenantId: string; readonly worldId: string },
  declared: boolean | undefined,
): Promise<boolean> {
  if (declared !== undefined) return Promise.resolve(declared);
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const { rows } = await client.query(
      "SELECT 1 FROM clockgrove.undo_lines WHERE tenant_id=$1 AND world_id=$2 AND NOT branch",
      [scope.tenantId, scope.worldId],
    );
    return rows.length !== 0;
  });
}

/** Consecutive stays in a player's own record. A crossing commits the departure before
 * the arrival, even when neither clock advances. Leaving closes a stay too, since
 * rejoining takes the player back to the entry place. Match the attributed membership
 * rather than its room: visitor_authorized checks that it reaches the partition. */
export function playerStays(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    if (cut) return [];
    const { rows } = await client.query(
      `SELECT e.space_id, m.membership_id, m.persona_id, e.partition_sequence::text AS sequence,
              (e.payload->>'kind'='left' OR coalesce(e.payload->>'crossing'='departs',false)) AS leaving
         FROM clockgrove.player_memberships($1,$2,$3,clockgrove.runtime_principal_id()) m
         JOIN clockgrove.events e ON e.attribution->>'worldMembershipId'=m.membership_id
          AND e.attribution->>'personaId'=m.persona_id
        WHERE (e.tenant_id,e.world_id,e.timeline_id)=($1,$2,$3)
          AND e.principal_id=clockgrove.runtime_principal_id()
          AND e.event_type='VisitorTransition'
          AND clockgrove.visitor_authorized($1,$2,$3,e.partition_id,e.space_id,m.membership_id,m.persona_id,NULL,NULL,'runtime:world-observe')
          AND (e.payload->>'kind' IN ('joined','left') OR e.payload->>'crossing' IS NOT NULL)
        ORDER BY e.journal_position`,
      [scope.tenantId, scope.worldId, scope.timelineId],
    );
    const stays: {
      spaceId: SpaceId;
      worldMembershipId: WorldMembershipId;
      personaId: WorldPersonaId;
      from: bigint;
      through?: bigint;
    }[] = [];
    for (const row of rows as {
      space_id: string;
      membership_id: string;
      persona_id: string;
      sequence: string;
      leaving: boolean;
    }[]) {
      const previous = stays.at(-1);
      if (row.leaving) {
        if (previous?.spaceId === row.space_id) previous.through = BigInt(row.sequence);
      } else if (!previous || previous.through !== undefined || previous.spaceId !== row.space_id) {
        stays.push({
          spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
          worldMembershipId: decodeOpaqueId(row.membership_id, "WorldMembershipId"),
          personaId: decodeOpaqueId(row.persona_id, "WorldPersonaId"),
          from: BigInt(row.sequence),
        });
      }
    }
    return stays;
  });
}

/** What the answer to one of a visitor's own acts told them, and where the act stands in the journal. */
export interface OwnAnswer {
  /** The act's first event or, when a character's no left none, its command. */
  readonly eventId: string;
  /** Where the act stands: a declined one, at the last event before it. */
  readonly sequence: bigint;
  readonly simulationTime: bigint;
  /** The answer as its receipt keeps it. */
  readonly value: Readonly<Record<string, unknown>>;
  /** What a ruling on the visitor's own words said, when they came to something. */
  readonly ruling: string | null;
}

/**
 * The first event the caller's notebook may cite: the one that gave them a place in this partition or,
 * in a preview they were in when it forked, its first own. Undefined when they never had a place.
 */
export function visitorSince(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
): Promise<bigint | undefined> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values, cut } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `SELECT min(partition_sequence)::text AS sequence ${lineage} AND event_type='VisitorTransition'
         AND principal_id=clockgrove.runtime_principal_id()
         AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9`,
      values,
    );
    const { sequence } = rows[0] as { sequence: string | null };
    if (sequence === null) return undefined;
    const [since, own] = [BigInt(sequence), cut ? BigInt(cut.sequence) + 1n : 0n];
    return since > own ? since : own;
  });
}

/** Scope a player's remembered introductions to this stay and the current undo line. */
export function recognitionVisit(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  head: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values, cut } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `SELECT event_id, partition_sequence::text AS sequence,
              (SELECT max(through_sequence)::text FROM clockgrove.taken_back
                WHERE tenant_id=$1 AND timeline_id=$3 AND partition_id=$4) AS undone
         ${lineage} AND event_type='VisitorTransition' AND partition_sequence <= $10
           AND principal_id=clockgrove.runtime_principal_id()
           AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9
           AND (payload->>'kind'='joined' OR payload->>'crossing'='arrives')
         ORDER BY partition_sequence DESC LIMIT 1`,
      [...values, head.toString()],
    );
    return decodeRecognitionVisit(rows[0], cut);
  });
}

export function decodeRecognitionVisit(value: unknown, cut?: { sequence: string }) {
  const visit = value as { event_id: string; sequence: string; undone: string | null } | undefined;
  if (!visit) return undefined;
  const after = BigInt(visit.sequence) - 1n;
  return {
    entry: visit.event_id,
    undone: visit.undone,
    after: cut && BigInt(cut.sequence) > after ? BigInt(cut.sequence) : after,
  };
}

/** Decision: as many visits to one place as are looked back at for what the caller saw of it. */
const VISITS = 16;

/**
 * The caller's last visits to `spaceId` that began after `after` and no later than `through`, newest
 * first: from the event that brought them in, through the one before their next move or `through`.
 */
export function visitsToRooms(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  rooms: readonly string[],
  after: bigint,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `WITH visits AS (SELECT partition_sequence AS sequence, payload,
                      lead(partition_sequence) OVER (ORDER BY partition_sequence) AS next
                 ${lineage} AND event_type='VisitorTransition'
                 AND principal_id=clockgrove.runtime_principal_id()
                 AND attribution->>'worldMembershipId'=$8 AND attribution->>'personaId'=$9
                 AND partition_sequence>$11::bigint AND partition_sequence<=$12::bigint),
        ranked AS (SELECT payload->>'spaceId' AS room,sequence, next,
          row_number() OVER(PARTITION BY payload->>'spaceId' ORDER BY sequence DESC) AS rank
          FROM visits WHERE payload->>'spaceId'=ANY($10::text[]) AND payload->>'kind'<>'left'
          AND payload->>'crossing' IS DISTINCT FROM 'departs')
        SELECT room,sequence::text AS "from",coalesce(next-1,$12::bigint)::text AS through
          FROM ranked WHERE rank<=${VISITS} ORDER BY rank`,
      [...values, rooms, after.toString(), through.toString()],
    );
    return (rows as { room: string; from: string; through: string }[]).map((visit) => ({
      room: visit.room,
      from: BigInt(visit.from),
      through: BigInt(visit.through),
    }));
  });
}

export async function visitorVisits(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  spaceId: string,
  after: bigint,
  through: bigint,
) {
  return (await visitsToRooms(client, authorization, scope, [spaceId], after, through)).map(
    ({ from, through }) => ({ from, through }),
  );
}

/** Where the events `eventIds` stand, of those in play after `after`. */
export function eventPlaces(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  eventIds: readonly string[],
  after: bigint,
): Promise<ReadonlyMap<string, bigint>> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `SELECT event_id AS id, partition_sequence::text AS sequence ${lineage}
         AND $8::text IS NOT NULL AND $9::text IS NOT NULL
         AND event_id=ANY($10::text[]) AND partition_sequence>$11`,
      [...values, eventIds, after.toString()],
    );
    return new Map(
      (rows as { id: string; sequence: string }[]).map(({ id, sequence }) => [
        id,
        BigInt(sequence),
      ]),
    );
  });
}

/** Decision: a character answers for one of its last few replies, each of at most four lines. */
const LINES = 16;
/** Decision: as far back as they are looked for, a flashback's own `catchUpEvents`. */
const LINES_WITHIN = 4_000n;

/** What a character said to one player before a line of theirs. */
export interface ResidentLines {
  /** Its last lines, newest first. */
  readonly lines: readonly { readonly eventId: string; readonly text: string }[];
  /** For each claim whose source it has given them, however long ago: the lines that said it, by the latest. */
  readonly sourced: ReadonlyMap<string, readonly string[]>;
}

/**
 * What `actorId` said aloud answering the caller, before the caller's own line `said`, and which lines it
 * already named as having said each of `claims`.
 */
export async function residentLinesBefore(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  said: Pick<
    StoredEvent,
    "tenantId" | "worldId" | "timelineId" | "partitionId" | "partitionSequence"
  >,
  actorId: string,
  claims: readonly string[],
): Promise<ResidentLines> {
  const before = BigInt(said.partitionSequence);
  // Both scans depend on the installed caller. A source can be older than the recent lines.
  const { rows } = await authorizedRead(
    client,
    authorization,
    `
    SELECT recent.*, NULL::text AS claim, NULL::jsonb AS "saidIn" FROM (
      SELECT event_id AS "eventId", payload->>'text' AS text, partition_sequence
      FROM clockgrove.events
      WHERE tenant_id=caller.tenant AND world_id=$1 AND timeline_id=$2 AND partition_id=$3
        AND event_type='VisitorSpeech' AND principal_id=clockgrove.runtime_principal_id()
        AND payload->>'speakerActorId'=$4 AND partition_sequence<$5 AND partition_sequence>=$6
      ORDER BY partition_sequence DESC LIMIT ${LINES}
    ) recent
    UNION ALL
    SELECT NULL,NULL,NULL,sourced.* FROM (
      SELECT DISTINCT ON (source->>'claim') source->>'claim' AS claim,
        coalesce(source->'saidIn', '[]') || CASE WHEN source ? 'saidIn' AND NOT source ? 'endsClaim'
          THEN '[]' ELSE jsonb_build_array(event_id) END AS "saidIn"
      FROM clockgrove.events CROSS JOIN LATERAL jsonb_array_elements(payload->'sources') source
      WHERE tenant_id=caller.tenant AND world_id=$1 AND timeline_id=$2 AND partition_id=$3
        AND event_type='VisitorSpeech' AND payload ? 'sources'
        AND principal_id=clockgrove.runtime_principal_id()
        AND payload->>'speakerActorId'=$4 AND partition_sequence<$5
        AND source->>'claim'=ANY($7::text[])
      ORDER BY source->>'claim', partition_sequence DESC
    ) sourced ORDER BY partition_sequence DESC`,
    [
      said.worldId,
      said.timelineId,
      said.partitionId,
      actorId,
      before.toString(),
      (before - LINES_WITHIN).toString(),
      claims,
    ],
  );
  const lines: { eventId: string; text: string }[] = [];
  const sourced = new Map<string, readonly string[]>();
  for (const { claim, saidIn, eventId, text } of rows as {
    claim: string | null;
    saidIn: string[];
    eventId: string;
    text: string;
  }[]) {
    if (claim === null) lines.push({ eventId, text });
    else sourced.set(claim, saidIn);
  }
  return { lines, sourced };
}

/**
 * What the caller's own acts told them, for acts whose first event is after `after` and no later than
 * `through`. It starts from the journal's events, so an act that is out of play tells nothing. An act a
 * character declined has no event: it stands at the last one before it, and is in play while that is.
 * With `first`, `after` is where the caller's notebook starts, and one declined there is told too.
 */
export function visitorAnswers(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  after: bigint,
  through: bigint,
  first: boolean,
): Promise<readonly OwnAnswer[]> {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    // An act may have left only private evidence; that evidence is counted here and never returned.
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `WITH acts AS (
           SELECT DISTINCT ON (command_id) command_id, timeline_id, event_id, partition_sequence, simulation_time
             ${lineage} AND partition_sequence>$10 AND partition_sequence<=$11
            ORDER BY command_id, partition_sequence)
         SELECT a.event_id AS "eventId", a.partition_sequence::text AS sequence,
                a.simulation_time::text AS "simulationTime", r.result->'value' AS value, ruled.reason AS ruling
           FROM acts a
           JOIN clockgrove.command_receipts r ON r.tenant_id=$1 AND r.command_id=a.command_id
           LEFT JOIN LATERAL (
             SELECT e.payload#>>'{outcome,reason}' AS reason FROM clockgrove.events e
              WHERE e.tenant_id=$1 AND e.command_id=a.command_id AND e.timeline_id=a.timeline_id
                AND e.event_type='visitor.referee' AND NOT coalesce(e.payload->'outcome' ? 'code', true)
              LIMIT 1) ruled ON true
          WHERE r.status='committed' AND r.attribution->>'principalId'=clockgrove.runtime_principal_id()
            AND r.attribution->>'worldMembershipId'=$8 AND r.attribution->>'personaId'=$9
            AND (r.result->'value' ?| ARRAY['answer','examined','found','learned','sounds'] OR ruled.reason IS NOT NULL)
            AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE e.tenant_id=$1 AND e.command_id=a.command_id
              AND e.timeline_id=a.timeline_id AND e.partition_id=$4 AND e.partition_sequence<=$10)
          ORDER BY a.partition_sequence`,
        [...values, after.toString(), through.toString()],
      ),
    );
    const declined = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `SELECT r.command_id AS "eventId", told->>'after' AS sequence,
                told->>'simulationTime' AS "simulationTime", NULL AS ruling,
                jsonb_build_object('visitorSpaceId', told->'spaceId',
                  'answer', told - ARRAY['spaceId','after','simulationTime']) AS value
           FROM clockgrove.command_receipts r
           CROSS JOIN LATERAL (SELECT r.result#>'{projectionDelta,answered}' AS told) answered
          WHERE r.tenant_id=$1 AND r.status='rejected' AND r.result->'projectionDelta' ? 'answered'
            AND r.target_address->>'worldId'=$2 AND r.target_address->>'timelineId'=$3
            AND r.routed_space_id=$5
            AND r.attribution->>'principalId'=clockgrove.runtime_principal_id()
            AND r.attribution->>'worldMembershipId'=$8 AND r.attribution->>'personaId'=$9
            AND (told->>'after')::bigint>=$10 AND ($12 OR (told->>'after')::bigint>$10)
            AND (told->>'after')::bigint<=$11
            AND EXISTS (SELECT 1 ${lineage} AND partition_sequence=(told->>'after')::bigint)
          ORDER BY (told->>'after')::bigint, r.committed_at, r.command_id`,
        [...values, after.toString(), through.toString(), first],
      ),
    );
    return (
      [...rows, ...declined.rows] as (Omit<OwnAnswer, "sequence" | "simulationTime"> &
        Record<string, string>)[]
    ).map(({ eventId, sequence, simulationTime, value, ruling }) => ({
      eventId,
      sequence: BigInt(sequence!),
      simulationTime: BigInt(simulationTime!),
      value,
      ruling,
    }));
  });
}

/** The first occurrence in play and its event causes. Only an earlier event can be a cause.
 * Decision: stop at 32 links so one answer cannot walk an entire world's history. */
export function accountRecord(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: VisitorScope,
  type: string,
  kind: string | null,
  through: bigint,
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { values } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `WITH RECURSIVE root AS (
       SELECT event_id, causation_id, partition_sequence, payload, payload_hash, attribution->>'personaId' AS persona
       ${lineage} AND $8::text IS NOT NULL AND $9::text IS NOT NULL
       AND event_type=$10 AND ($11::text IS NULL OR payload->>'kind'=$11)
       AND partition_sequence <= $12
       ORDER BY partition_sequence LIMIT 1
     ), chain AS (
       SELECT event_id, causation_id, partition_sequence, 0 AS depth FROM root
       UNION ALL
       SELECT prior.*, chain.depth + 1 FROM chain CROSS JOIN LATERAL (
         SELECT event_id, causation_id, partition_sequence ${lineage}
           AND event_id=chain.causation_id AND partition_sequence<chain.partition_sequence
       ) prior WHERE chain.depth < 32
     )
     SELECT payload, payload_hash AS hash, persona, ARRAY(SELECT event_id FROM chain) AS causes FROM root`,
      [...values, type, kind, through.toString()],
    );
    return rows[0] as
      | { payload: Record<string, unknown>; hash: string; persona: string | null; causes: string[] }
      | undefined;
  });
}
