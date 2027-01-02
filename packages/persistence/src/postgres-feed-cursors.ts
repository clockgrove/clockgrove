import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { TimelineId, WorldId } from "@clockgrove/contracts";
import type { SummaryEventCheckpoint } from "./postgres-summary-events.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** One monotone read position per authenticated member and world timeline. */
export class PostgreSqlFeedCursors {
  constructor(private readonly client: PostgreSqlClient) {}

  async readCheckpoint(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
  ): Promise<SummaryEventCheckpoint & { readonly simulationTime: bigint }> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const { rows } = await this.client.query(
          `SELECT coalesce(c.transaction_id::text,'0') AS transaction_id,
          coalesce(c.journal_position::text,'0') AS journal_position,
          coalesce(c.simulation_time,clockgrove.feed_cursor_baseline(clockgrove.runtime_tenant_id(),$1,$2))::text AS simulation_time
        FROM (VALUES (1)) AS baseline(singleton)
        LEFT JOIN clockgrove.member_feed_cursors c
          ON c.tenant_id=clockgrove.runtime_tenant_id() AND c.world_id=$1 AND c.timeline_id=$2
          AND c.principal_id=clockgrove.runtime_principal_id()`,
          [worldId, timelineId],
        );
        const row = rows[0] as
          | { transaction_id: string; journal_position: string; simulation_time: string }
          | undefined;
        return row
          ? {
              transactionId: BigInt(row.transaction_id),
              journalPosition: BigInt(row.journal_position),
              simulationTime: BigInt(row.simulation_time),
            }
          : { transactionId: 0n, journalPosition: 0n, simulationTime: 0n };
      },
    );
  }

  async advanceCheckpoint(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    checkpoint: SummaryEventCheckpoint,
    simulationTime: bigint,
  ): Promise<void> {
    if (checkpoint.transactionId < 0n || checkpoint.journalPosition < 0n || simulationTime < 0n)
      throw new RangeError("negative summary checkpoint");
    await withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `INSERT INTO clockgrove.member_feed_cursors
        (tenant_id,world_id,timeline_id,principal_id,transaction_id,journal_position,simulation_time)
        VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),$3::xid8,$4,$5)
        ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
        SET transaction_id=excluded.transaction_id,journal_position=excluded.journal_position,
          simulation_time=greatest(member_feed_cursors.simulation_time,excluded.simulation_time)
        WHERE (excluded.transaction_id,excluded.journal_position) >
          (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
        RETURNING journal_position::text`,
        [
          worldId,
          timelineId,
          String(checkpoint.transactionId),
          String(checkpoint.journalPosition),
          String(simulationTime),
        ],
      );
      if (rows.length === 0)
        throw new AuthorizationRefusedError("summary checkpoint did not advance");
    });
  }

  async read(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
  ): Promise<bigint | null> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT journal_position::text FROM clockgrove.member_feed_cursors
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
           AND principal_id=clockgrove.runtime_principal_id()`,
          [worldId, timelineId],
        );
        const row = result.rows[0] as { journal_position: string } | undefined;
        return row ? BigInt(row.journal_position) : null;
      },
    );
  }

  async advance(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    position: bigint,
  ): Promise<bigint> {
    if (position < 0n) throw new RangeError("negative feed cursor");
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `INSERT INTO clockgrove.member_feed_cursors
         (tenant_id,world_id,timeline_id,principal_id,transaction_id,journal_position,simulation_time)
         SELECT tenant_id,world_id,timeline_id,clockgrove.runtime_principal_id(),transaction_id,journal_position,simulation_time
         FROM clockgrove.events
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
           AND journal_position=$3 AND privacy_class='public_scene'
           AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
           AND clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,clockgrove.runtime_principal_id())
           AND clockgrove.summary_event_observable(tenant_id,world_id,timeline_id,space_id)
         ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
         SET transaction_id=CASE WHEN (excluded.transaction_id,excluded.journal_position) >
               (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
             THEN excluded.transaction_id ELSE member_feed_cursors.transaction_id END,
             journal_position=CASE WHEN (excluded.transaction_id,excluded.journal_position) >
               (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
             THEN excluded.journal_position ELSE member_feed_cursors.journal_position END,
             simulation_time=CASE WHEN (excluded.transaction_id,excluded.journal_position) >
               (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
             THEN greatest(member_feed_cursors.simulation_time,excluded.simulation_time)
             ELSE member_feed_cursors.simulation_time END
         RETURNING journal_position::text`,
        [worldId, timelineId, position.toString()],
      );
      const row = result.rows[0] as { journal_position: string } | undefined;
      if (!row) throw new AuthorizationRefusedError("summary checkpoint unavailable");
      return BigInt(row.journal_position);
    });
  }
}

type GuestSceneScope = {
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitionId: string;
};

/**
 * Where the guest read to: from their own join, even if its reply was lost before the first read.
 * `watchedFrom`: where they began to perceive as a watcher, who never joins; null for anyone else.
 */
export function guestScenePosition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GuestSceneScope & {
    readonly spaceId: string;
    readonly personaId: string;
    readonly worldMembershipId: string;
  },
): Promise<{
  /** The fallback position is the joining event itself, still unread. */
  readonly atJoin: boolean;
  readonly looked: bigint | null;
  readonly consumed: bigint | null;
  readonly watchedFrom: bigint | null;
  readonly opening: string | null;
}> {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const { rows } = await client.query(scenePositionSql("$1", "$2", "$3", "$4", "$5", "$6"), [
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      scope.personaId,
      scope.worldMembershipId,
    ]);
    return decodeScenePosition(rows[0]);
  });
}

export function scenePositionSql(
  world: string,
  timeline: string,
  partition: string,
  space: string,
  persona: string,
  membership: string,
) {
  return `SELECT c.guest_opening AS opening,
       CASE WHEN c.look_partition_id=${partition} THEN c.look_sequence::text END AS looked,
       (c.guest_partition_id IS DISTINCT FROM ${partition} OR c.guest_partition_sequence IS NULL) AS initial,
       CASE WHEN c.guest_partition_id=${partition} THEN c.guest_watched_from::text END AS watched,
       coalesce(
        CASE WHEN c.guest_partition_id=${partition} THEN c.guest_partition_sequence END,
        (SELECT partition_sequence FROM clockgrove.events
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=${world} AND timeline_id=${timeline}
           AND partition_id=${partition} AND space_id=${space} AND principal_id=clockgrove.runtime_principal_id()
           AND attribution->>'personaId'=${persona} AND attribution->>'worldMembershipId'=${membership}
           AND event_type='VisitorTransition'
           AND (payload->>'kind'='joined' OR payload->>'crossing'='arrives')
         ORDER BY partition_sequence LIMIT 1)
      )::text AS sequence
       FROM (VALUES (clockgrove.runtime_principal_id())) AS caller(id)
       LEFT JOIN clockgrove.member_feed_cursors c
         ON c.tenant_id=clockgrove.runtime_tenant_id() AND c.world_id=${world} AND c.timeline_id=${timeline}
           AND c.principal_id=caller.id`;
}

export function decodeScenePosition(value: unknown) {
  const row = value as {
    initial: boolean;
    looked: string | null;
    sequence: string | null;
    watched: string | null;
    opening: string | null;
  };
  const position = (text: string | null) => (text === null ? null : BigInt(text));
  return {
    looked: position(row.looked),
    atJoin: row.initial && row.sequence !== null,
    consumed: position(row.sequence),
    watchedFrom: position(row.watched),
    opening: row.opening,
  };
}

/** Exactly one concurrent entry gets to present the author's words. Never move the scene cursor. */
export function claimGuestOpening(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<GuestSceneScope, "worldId" | "timelineId">,
  opening: string,
): Promise<boolean> {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `INSERT INTO clockgrove.member_feed_cursors
         (tenant_id,world_id,timeline_id,principal_id,journal_position,simulation_time,guest_opening)
       VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),0,
         clockgrove.feed_cursor_baseline(clockgrove.runtime_tenant_id(),$1,$2),$3)
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
       SET guest_opening=excluded.guest_opening
       WHERE member_feed_cursors.guest_opening IS NULL
       RETURNING 1`,
      [scope.worldId, scope.timelineId, opening],
    );
    return rows.length === 1;
  });
}

// Look and independent replay use exactly the same seat and membership checks.
export const gameEndingsSql = (
  tenant: string,
  world: string,
  timeline: string,
  partition: string,
  membership: string,
  persona: string,
) => `CROSS JOIN LATERAL (
           -- Apply each partition's unread bounds before joining players.
           SELECT tenant_id, partition_id, space_id, event_id, journal_position, payload
             FROM clockgrove.events
            WHERE tenant_id=${tenant} AND world_id=${world} AND timeline_id=${timeline}
              AND partition_id=b.partition_id AND partition_sequence>b.prior AND partition_sequence<=b.head
              AND event_type='visitor.commons' AND payload#>>'{fact,action}'='game-ended'
            OFFSET 0
         ) e CROSS JOIN LATERAL (
           SELECT ${membership}::text AS membership_id, ${persona}::text AS persona_id WHERE e.partition_id=${partition}
           UNION ALL
           SELECT DISTINCT m.membership_id, m.persona_id
             FROM clockgrove.player_memberships(e.tenant_id,${world},${timeline},clockgrove.runtime_principal_id()) m
            WHERE e.partition_id<>${partition} AND (m.space_id=e.space_id OR
              clockgrove.home_of_space(e.tenant_id,${world},m.space_id)=e.space_id)
         ) who
        WHERE e.payload#>'{fact,players}' @> jsonb_build_array(jsonb_build_object(
            'principalId',clockgrove.runtime_principal_id(),'worldMembershipId',who.membership_id,'personaId',who.persona_id))`;

const personalEndings = gameEndingsSql(
  "clockgrove.runtime_tenant_id()",
  "$1",
  "$2",
  "$3",
  "$5",
  "$6",
);

/** Merge the player's game notices, even those from places they left, into their
 * own ordered items. Journal positions never become visitor cursors. */
export function replayGuestEndings(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GuestSceneScope & { personaId: string; worldMembershipId: string },
  through: bigint,
  items: readonly { partition: string; sequence: string }[],
) {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `WITH bounds AS (
         SELECT partition_id, 0 AS prior,
                CASE WHEN partition_id=$3 THEN $4::bigint ELSE covered_head_sequence END AS head
           FROM clockgrove.partition_states
          WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
       ), seen AS MATERIALIZED (
         SELECT e.journal_position
           FROM jsonb_to_recordset($7::jsonb) AS i(partition text, sequence bigint)
           JOIN clockgrove.events e ON e.partition_id=i.partition AND e.partition_sequence=i.sequence
          WHERE e.tenant_id=clockgrove.runtime_tenant_id() AND e.world_id=$1 AND e.timeline_id=$2
       )
       SELECT e.event_id, who.membership_id, who.persona_id, e.payload->'fact' AS fact,
              (SELECT count(*)::int FROM seen WHERE journal_position < e.journal_position) AS preceding
         FROM bounds b
         ${personalEndings}
        ORDER BY e.journal_position`,
      [
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        through.toString(),
        scope.worldMembershipId,
        scope.personaId,
        JSON.stringify(items),
      ],
    );
    return rows as readonly {
      event_id: string;
      membership_id: string;
      persona_id: string;
      fact: unknown;
      preceding: number;
    }[];
  });
}

/**
 * A private hearing can follow the last public event. Keep its position out of the public feed.
 * `watching`: the guest begins to watch here, which is kept once.
 */
export async function advanceGuestScenePosition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GuestSceneScope,
  through: bigint,
  watching = false,
  seat?: { personaId: string; worldMembershipId: string },
) {
  return withClientTransaction(client, { authorization }, async () => {
    await client.query(
      `INSERT INTO clockgrove.member_feed_cursors
        (tenant_id,world_id,timeline_id,principal_id,journal_position,simulation_time,
         guest_partition_id,guest_partition_sequence,guest_watched_from,guest_seen_at)
       VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),0,
         clockgrove.feed_cursor_baseline(clockgrove.runtime_tenant_id(),$1,$2),$3,$4,CASE WHEN $5 THEN $4::bigint END,statement_timestamp())
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
       SET guest_seen_at=greatest(member_feed_cursors.guest_seen_at,excluded.guest_seen_at),
           guest_partition_id=excluded.guest_partition_id,
           guest_partition_sequence=excluded.guest_partition_sequence,
           guest_watched_from=coalesce(member_feed_cursors.guest_watched_from,excluded.guest_watched_from)
       WHERE member_feed_cursors.guest_partition_id IS DISTINCT FROM excluded.guest_partition_id
         OR member_feed_cursors.guest_partition_sequence <= excluded.guest_partition_sequence`,
      [scope.worldId, scope.timelineId, scope.partitionId, through.toString(), watching],
    );
    if (!seat || watching) return [];
    // The upsert locked this player's cursor. Read and advance all places at one snapshot,
    // never past the local scene that was actually read.
    const { rows } = await client.query(
      `WITH bounds AS MATERIALIZED (
         SELECT p.partition_id,
                coalesce((c.guest_game_positions ->> p.partition_id)::bigint,0) AS prior,
                CASE WHEN p.partition_id=$3 THEN $4::bigint ELSE p.covered_head_sequence END AS head
           FROM clockgrove.partition_states p
           JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id)
          WHERE p.tenant_id=clockgrove.runtime_tenant_id() AND p.world_id=$1 AND p.timeline_id=$2
            AND c.principal_id=clockgrove.runtime_principal_id()
       ), advanced AS (
         UPDATE clockgrove.member_feed_cursors
            SET guest_game_positions=(SELECT jsonb_object_agg(partition_id,greatest(prior,head)) FROM bounds)
          WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
            AND principal_id=clockgrove.runtime_principal_id() AND EXISTS (SELECT FROM bounds WHERE head>prior)
       )
       SELECT e.event_id, who.membership_id, who.persona_id, e.payload->'fact' AS fact
         FROM bounds b
         ${personalEndings}
        ORDER BY e.journal_position`,
      [
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        through.toString(),
        seat.worldMembershipId,
        seat.personaId,
      ],
    );
    return rows as readonly {
      event_id: string;
      membership_id: string;
      persona_id: string;
      fact: unknown;
    }[];
  });
}

/** An app look must not acknowledge unread speech or advance the guest feed. */
export async function rememberVisitorLook(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GuestSceneScope,
  through: bigint,
) {
  await withClientTransaction(client, { authorization }, async () => {
    await client.query(
      `INSERT INTO clockgrove.member_feed_cursors
        (tenant_id,world_id,timeline_id,principal_id,journal_position,simulation_time,
         look_partition_id,look_sequence)
       VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),0,
         clockgrove.feed_cursor_baseline(clockgrove.runtime_tenant_id(),$1,$2),$3,$4)
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
       SET look_partition_id=excluded.look_partition_id, look_sequence=excluded.look_sequence
       WHERE member_feed_cursors.look_partition_id IS DISTINCT FROM excluded.look_partition_id
          OR member_feed_cursors.look_sequence < excluded.look_sequence`,
      [scope.worldId, scope.timelineId, scope.partitionId, through.toString()],
    );
  });
}

/** Record a page read without acknowledging any unread perceptions. */
export async function recordGuestVisit(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<GuestSceneScope, "worldId" | "timelineId">,
): Promise<void> {
  await withClientTransaction(client, { authorization }, async () => {
    await client.query(
      `INSERT INTO clockgrove.member_feed_cursors
         (tenant_id,world_id,timeline_id,principal_id,journal_position,simulation_time,guest_seen_at)
       VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),0,
         clockgrove.feed_cursor_baseline(clockgrove.runtime_tenant_id(),$1,$2),statement_timestamp())
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
       SET guest_seen_at=greatest(member_feed_cursors.guest_seen_at,excluded.guest_seen_at)`,
      [scope.worldId, scope.timelineId],
    );
  });
}
