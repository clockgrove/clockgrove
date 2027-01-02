import type {
  ArtifactStore,
  EncodedPartitionCognition,
  InstalledVisitorPolicy,
  LockedPartitionState,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
  TimelineClockPolicy,
  WorldVisitors,
} from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  CLOCK_POLICY_CHANGED,
  canonicalBytes,
  clockRunsOnItsOwn,
  decodeTimelineClockPolicy,
  decodeVisitorTransition,
  decodeWorldContinuation,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  LEARNED_READ_LIMIT,
  snapshotCompatibility,
  type VisitorLooker,
  visitorCommandGrant,
  visitorKey,
  visitorView,
} from "@clockgrove/application";
import {
  decodeCanonicalNode,
  decodeOpaqueId,
  decodePrivacyCeiling,
  FLASHBACK_BOUNDS,
  type PartitionId,
  type SpaceId,
  type StreamId,
} from "@clockgrove/contracts";
import type { GamesState } from "@clockgrove/domain";
import { decodeScenePosition, scenePositionSql } from "./postgres-feed-cursors.js";
import {
  decodeLookNews,
  deliverLook,
  deliveryHint,
  type LookDelivery,
} from "./postgres-look-news.js";
import { decodeRecognitionVisit } from "./postgres-notebook.js";
import { OwnerSeatTakenError } from "./postgres-owner-placements.js";
import {
  alarmContent,
  contentFor,
  heldContent,
  heldPacks,
  type PackFacts,
  type PackIdentity,
} from "./postgres-pack-content.js";
import {
  decodePartitionCognitionRow,
  readPartitionCognition,
} from "./postgres-partition-cognition.js";
import {
  decodeParty,
  decodePlayersElsewhere,
  playersElsewhereSql,
} from "./postgres-place-elsewhere.js";
import { rememberRows } from "./postgres-place-glance.js";
import { lookRoster } from "./postgres-place-visitors.js";
import { type WordHistory, wordHistorySql } from "./postgres-referee.js";
import {
  decodeSceneReplay,
  type RecognitionHint,
  sceneEvents,
  sceneReplaySql,
} from "./postgres-scene-replay.js";
import {
  DUE_ORDER,
  decodeContinuationRow,
  decodePendingScheduleRow,
  readContinuation,
  readPendingSchedules,
  SCHEDULE_COLUMNS,
  STANDING_DUE,
} from "./postgres-schedules.js";
import { listedSnapshot, listedSnapshotSql } from "./postgres-snapshots.js";
import type { PostgreSqlBranchTimelines } from "./postgres-timeline-branches.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import {
  authorizedRead,
  installAuthorization,
  withClientStatement,
  withClientTransaction,
} from "./postgres-transaction.js";
import { decodeQuestions } from "./postgres-undo.js";
import {
  assertReader,
  authorizeReader,
  decodeBrought,
  decodeEarlierPlaces,
  decodeHeard,
  passedMediaSql,
  presentPersonas,
  visitorBrought,
  withdrawnThings,
} from "./postgres-visitors.js";
import { openWaitedActs, waitedActsSql } from "./postgres-waiting-acts.js";
import type { ActInstallation } from "./postgres-world-act.js";
import {
  CLOCK_POLICY_COLUMNS,
  clockPolicyOf,
  decodeFatalQuestion,
  decodeLockedPartitionState,
  decodeShopDeeds,
  fatalQuestionSql,
  readTimelineClockPolicy,
  record,
  text,
} from "./postgres-world-command.js";
import { birthStateSql, storedBirth } from "./postgres-world-provisioning.js";

// Match fatalScene's canonical bytes at the selected head. Its partition is the kernel's
// header ID, which may differ from the routed place ID.
const fatalSceneFormat = new TextDecoder()
  .decode(canonicalBytes(["%s", "%s", "%s", 0n, "%s", 0n]))
  .replaceAll(/"(%s|0)"/gu, "%s");

export interface HydratedWorldOwner extends LockedPartitionState {
  readonly partitionId: PartitionId;
  readonly spaceId: SpaceId;
  readonly streamId: StreamId;
  readonly routingEpoch: bigint;
}

/** A space's canonical placement: what routing a command needs, without its state document. */
export interface WordContext {
  readonly wordHistory: WordHistory;
  readonly introductions?: readonly string[];
  readonly revision: string;
  readonly installation: ActInstallation;
  readonly passed: Awaited<ReturnType<typeof import("./postgres-visitors.js").passedMedia>>;
}
export interface WorldOwnerRoute {
  readonly partitionId: PartitionId;
  readonly spaceId: SpaceId;
  readonly streamId: StreamId;
  readonly routingEpoch: bigint;
}

/** What alarm planning and an advance read before any lock: the clock row and next deadline. */
export interface ClockOwnerState extends WorldOwnerRoute {
  readonly catchUp?: true;
  readonly gameDeadline?: bigint | null;
  readonly sealedDeadline?: bigint;
  readonly authorization: RuntimeAuthorizationContext;
  readonly policy: TimelineClockPolicy;
  readonly previewStopped?: true;
  readonly simulationTime: bigint;
  readonly revision: bigint;
  /** The admitted high-water mark, never behind simulation time. */
  readonly horizon: bigint;
  readonly continuation: boolean;
  /** When requested, the partition head whose rule pass still needs recovery. */
  readonly unsettledRuleHead?: bigint;
  readonly nextDueAt: bigint | null;
}

// An arrival is recorded by the receiving owner, under the player's identity
// there. Match that membership only outside the caller's own partition.
function undoneSql(partition: string, persona: string, membership: string) {
  return `SELECT DISTINCT ON (memory.room, memory.passage) memory.room,
                e.payload, e.payload_hash AS "payloadHash"
           FROM clockgrove.taken_back g
           JOIN clockgrove.journal_events e USING (tenant_id, timeline_id, partition_id)
           CROSS JOIN LATERAL (
             SELECT view->>'spaceId' AS room, NULL::jsonb AS passage
               FROM jsonb_array_elements(e.payload->'places') AS view
             UNION ALL
             SELECT NULL, jsonb_build_array(e.payload->'fromSpaceId', e.payload->'exit', e.payload->'spaceId')
              WHERE e.payload->>'kind'='moved'
                AND (e.payload->>'crossing' IS NULL OR e.payload->>'crossing'='arrives')
           ) memory
          WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3
            AND e.partition_sequence > g.after_sequence AND e.partition_sequence <= g.through_sequence
            AND e.event_type='VisitorTransition'
            AND e.attribution->>'principalId'=clockgrove.runtime_principal_id()
            AND CASE WHEN e.partition_id=${partition} THEN
                  e.attribution->>'personaId'=${persona} AND e.attribution->>'worldMembershipId'=${membership}
                ELSE (e.attribution->>'personaId', e.attribution->>'worldMembershipId') IN (
                  SELECT persona_id, membership_id
                    FROM clockgrove.player_memberships($1,$2,$3,clockgrove.runtime_principal_id())
                ) END
          ORDER BY memory.room, memory.passage, e.journal_position DESC`;
}

function decodeUndone(rows: readonly unknown[]) {
  const visits = rows.map((row) => ({
    room: record(row, "undone visit").room,
    visit: decodeVisitorTransition(row),
  }));
  return {
    places: visits.flatMap(
      ({ room, visit }) => visit.places?.filter((place) => place.spaceId === room) ?? [],
    ),
    crossings: visits.flatMap(({ room, visit }) =>
      room === null && visit.kind === "moved"
        ? [{ fromSpaceId: visit.fromSpaceId, exit: visit.exit, spaceId: visit.spaceId }]
        : [],
    ),
  };
}

const PHYSICAL_SNAPSHOT = `
      state.document_version AS "documentVersion", state.document,
      clockgrove.read_partition_rows(state.tenant_id,state.timeline_id,state.partition_id) AS rows,
      state.document_hash AS "documentHash", state.state_hash AS "stateHash",
      state.simulation_time::text AS "simulationTime",
      (SELECT coalesce(jsonb_agg(pending),'[]') FROM (
        SELECT ${SCHEDULE_COLUMNS} FROM clockgrove.partition_schedules schedule
        WHERE tenant_id=head.tenant_id AND timeline_id=head.timeline_id AND partition_id=head.partition_id
          AND status='pending' ORDER BY ${DUE_ORDER}
      ) pending) AS schedules,
      (SELECT jsonb_build_object('document_version',document_version,'document',document,'cognition_hash',cognition_hash)
        FROM clockgrove.partition_cognition
        WHERE tenant_id=head.tenant_id AND timeline_id=head.timeline_id AND partition_id=head.partition_id) AS cognition,
    `;
const BROUGHT_SNAPSHOT = `        (SELECT coalesce(jsonb_agg(jsonb_build_object('objectId',payload->>'objectId',
          'mediaId',payload->>'mediaId','mediaKind',payload->>'mediaKind','personaId',payload->>'personaId')
          ORDER BY partition_sequence),'[]')
         FROM clockgrove.journal_events events
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=head.partition_id
           AND space_id=$4 AND event_type='visitor.brought' AND partition_sequence<=state.covered_head_sequence
           AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
             WHERE gone.tenant_id=$1 AND gone.timeline_id=$3 AND gone.partition_id=head.partition_id
             AND gone.after_sequence<events.partition_sequence AND gone.through_sequence>=events.partition_sequence)
           AND NOT EXISTS (SELECT FROM clockgrove.events gone WHERE gone.tenant_id=$1 AND gone.world_id=$2
             AND gone.timeline_id=$3 AND gone.event_type='visitor.withdrawn'
             AND gone.payload->>'objectId'=events.payload->>'objectId'))`;

const ROUTE_FROM = `FROM clockgrove.timeline_partitions AS head
           JOIN clockgrove.streams AS stream USING (tenant_id, world_id, timeline_id, partition_id, space_id)
           JOIN clockgrove.partition_states AS state USING (tenant_id, world_id, timeline_id, partition_id, space_id)
           JOIN (SELECT tenant_id,world_id,timeline_id,kind FROM clockgrove.timelines WHERE state='active') AS timeline USING (tenant_id,world_id,timeline_id)`;

const PLACE_HEAD = `head.partition_id, head.space_id, stream.stream_id, head.routing_epoch::text AS routing_epoch,
          state.revision::text AS revision, state.covered_head_sequence::text AS "coveredHeadSequence",
          state.clock_owner_generation::text AS generation,
          installation.content_hash AS "packContentHash", installation.pack_id AS "packId",
          installation.pack_version AS "packVersion", ${PHYSICAL_SNAPSHOT}
          state.continuation, state.continuation_hash, state.continuation_command_id, policy.*`;
const PLACE_ROUTE = `${ROUTE_FROM}
          JOIN clockgrove_birth.pack_installations installation USING (tenant_id,world_id)
          LEFT JOIN clockgrove_birth.world_birth_states birth USING (tenant_id,world_id,timeline_id)
          CROSS JOIN LATERAL (SELECT ${CLOCK_POLICY_COLUMNS} OFFSET 0) policy`;

function placeState(row: Record<string, unknown>) {
  if (!Array.isArray(row.schedules)) throw new TypeError("Missing place schedules");
  return {
    ...routeOf(row),
    ...decodeLockedPartitionState(
      row,
      row.schedules.map(decodePendingScheduleRow),
      decodeContinuationRow(row),
      row.cognition == null ? undefined : decodePartitionCognitionRow(row.cognition),
    ),
    clockPolicy: clockPolicyOf(row),
  };
}

export function routeOf(stored: Readonly<Record<string, unknown>>): WorldOwnerRoute {
  return {
    partitionId: decodeOpaqueId(stored.partition_id, "PartitionId"),
    spaceId: decodeOpaqueId(stored.space_id, "SpaceId"),
    streamId: decodeOpaqueId(stored.stream_id, "StreamId"),
    routingEpoch: BigInt(text(stored, "routing_epoch")),
  };
}

/** The ready scope's autonomous principal, inside the caller's transaction. */
async function resolveAutonomousAuthorization(
  client: PostgreSqlClient,
  scope: RuntimeAuthorizationScope,
): Promise<RuntimeAuthorizationContext | undefined> {
  const result = await client.query(
    `SELECT clockgrove.resolve_ready_clock_principal($1, $2, $3, $4) AS principal_id`,
    [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
  );
  const row = record(result.rows[0], "autonomous authority");
  return row.principal_id === null
    ? undefined
    : {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      };
}

export interface InstalledWorldResources {
  readonly shopQuoteSalt?: string;
  readonly packId: string;
  readonly packVersion: string;
  readonly contentHash: string;
  readonly resources: readonly {
    readonly kind: string;
    readonly id: string;
    readonly version: number;
    readonly path: string;
    readonly sha256: string;
    readonly content: Uint8Array;
  }[];
}

const RECOGNITION_VISIT = `LEFT JOIN LATERAL (
        SELECT jsonb_build_object('event_id',event_id,'sequence',partition_sequence::text,
            'undone',(SELECT max(through_sequence)::text FROM clockgrove.taken_back
              WHERE tenant_id=$1 AND timeline_id=$3 AND partition_id=head.partition_id)) AS visit
          FROM clockgrove.journal_events events
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=head.partition_id
            AND space_id=$4 AND event_type='VisitorTransition' AND partition_sequence<=state.covered_head_sequence
            AND principal_id=clockgrove.runtime_principal_id()
            AND attribution->>'worldMembershipId'=$5 AND attribution->>'personaId'=$6
            AND (payload->>'kind'='joined' OR payload->>'crossing'='arrives')
            AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
              WHERE gone.tenant_id=$1 AND gone.timeline_id=$3 AND gone.partition_id=head.partition_id
                AND gone.after_sequence<events.partition_sequence AND gone.through_sequence>=events.partition_sequence)
            AND EXISTS (SELECT FROM clockgrove.partition_state_rows body
              WHERE body.tenant_id=head.tenant_id AND body.timeline_id=head.timeline_id
                AND body.partition_id=head.partition_id AND body.collection='visitor' AND body.row_key<>$8)
          ORDER BY partition_sequence DESC LIMIT 1
      ) recognition ON true`;

type ListedWorld = { worldId: string; timelineId: string; spaceId: string; watching?: true };

// Resolve each world as the identity that requested the list. A claimed guest may
// have a different playing principal in each world. Install that principal only
// inside its correlated scan, after checking the original account's membership.
function listedSql(projection: string) {
  return `WITH checked AS MATERIALIZED (
    SELECT item.*,clockgrove.scoped_play_membership($1,settings.w,settings.tl,settings.s,settings.person,NULL) AS m
    FROM jsonb_to_recordset($3) item("worldId" text,"timelineId" text,"spaceId" text,watching boolean,start_at bigint,compatible jsonb)
    CROSS JOIN LATERAL (SELECT set_config('app.world_id',item."worldId",true) w,
      set_config('app.timeline_id',item."timelineId",true) tl,
      set_config('app.space_id',item."spaceId",true) s,
      set_config('app.principal_id',$2,true) person OFFSET 0) settings
  )
  SELECT c."worldId",c."timelineId",c.watching,place.*
  FROM checked c CROSS JOIN LATERAL (
    WITH player AS MATERIALIZED (
      SELECT set_config('app.principal_id',c.m->>'player_id',true) person,
        set_config('app.privacy_ceiling',c.m->>'privacy_ceiling',true) ceiling,
        c.m->>'player_membership' member,c.m->>'player_persona' persona,
        CASE WHEN c.watching THEN 'runtime:world-observe' ELSE 'runtime:world-command' END required
      WHERE c.m->>'banned_at' IS NULL AND c.m->>'player_banned'='false'
        AND c.m->>'signed_in'='false' AND c.m->>'player_membership' IS NOT NULL
        AND c.m#>'{privacy_ceiling,allowedCategories}' ? 'public_scene'
        AND CASE WHEN c.watching THEN c.m->'roles' ? 'world-watcher' AND c.m->'grants' ? 'runtime:world-observe'
                 ELSE c.m->'grants' ? 'runtime:world-command' END
    )
    SELECT player.*,physical.* FROM player CROSS JOIN LATERAL (
      ${projection}
      WHERE head.tenant_id=$1 AND head.world_id=c."worldId" AND head.timeline_id=c."timelineId"
        AND head.space_id=c."spaceId" AND timeline.kind='live'
        AND clockgrove.visitor_authorized($1,c."worldId",c."timelineId",head.partition_id,
          c."spaceId",player.member,player.persona,NULL,NULL,player.required)
      OFFSET 0
    ) physical OFFSET 0
  ) place`;
}

const listedFields = (sql: string) =>
  sql.replace(
    /\$(\d+)/gu,
    (_, key: string) =>
      [
        "",
        "$1",
        'c."worldId"',
        'c."timelineId"',
        'c."spaceId"',
        "player.member",
        "player.persona",
        "player.required",
        "format('[%s,%s,%s]',to_json(player.person),to_json(player.member),to_json(player.persona))",
      ][Number(key)]!,
  );

/** In the listing transaction. Bans, mutes, placements and bodies share the list's cut. */
export async function listedPlaces(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  worlds: readonly ListedWorld[],
) {
  const { tenantId, principalId } = authorization;
  const { rows } = await client.query(
    listedSql(`SELECT ${SEALED_DEADLINE_SQL} ${PLACE_HEAD},
    ARRAY(SELECT muted_id FROM clockgrove.my_player_mutes(head.tenant_id,head.world_id)) AS muted,
    ARRAY(SELECT field#>>'{1,1}' FROM clockgrove.partition_state_rows body
      CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
      WHERE body.tenant_id=head.tenant_id AND body.timeline_id=head.timeline_id
      AND body.partition_id=head.partition_id AND body.collection='visitor' AND field->>0='placedBy'
      AND clockgrove.visitor_authorized($1,head.world_id,head.timeline_id,head.partition_id,
        head.space_id,player.member,player.persona,NULL,field#>>'{1,1}',player.required)) AS admitted,
    recognition.visit, ${listedFields(BROUGHT_SNAPSHOT)} AS brought
    ${PLACE_ROUTE} ${listedFields(RECOGNITION_VISIT)}`),
    [tenantId, principalId, JSON.stringify(worlds)],
  );
  const places = rows.map((value) => record(value, "listed place"));
  const packs = new Map(heldPacks());
  const missing = places.filter((row) => !packs.has(text(row, "packContentHash")));
  if (missing.length) {
    const result = await client.query(
      `SELECT a.content_hash, a.authoring_declarations->'facts' AS facts,
      (SELECT jsonb_agg(jsonb_build_object('resource_kind',resource_kind,'resource_id',resource_id,
        'resource_version',resource_version,'path',path,'sha256',sha256,'content',encode(content,'base64'))
        ORDER BY path) FROM clockgrove_birth.pack_artifact_resources r
       WHERE (r.tenant_id,r.pack_id,r.pack_version)=(a.tenant_id,a.pack_id,a.pack_version)) resources
       FROM clockgrove_birth.pack_artifacts a WHERE tenant_id=$1 AND content_hash=ANY($2::text[])`,
      [tenantId, missing.map((row) => text(row, "packContentHash"))],
    );
    for (const value of result.rows) {
      const row = record(value, "listed pack");
      const hash = text(row, "content_hash");
      packs.set(hash, alarmContent(hash, row.resources, row.facts));
    }
  }
  return places.map((row) => {
    const stored = placeState(row);
    const worldId = decodeOpaqueId(row.worldId, "WorldId");
    const timelineId = decodeOpaqueId(row.timelineId, "TimelineId");
    const contentHash = text(row, "packContentHash");
    const content = packs.get(contentHash);
    if (!content) throw new Error("Missing listed pack");
    if (!Array.isArray(row.brought) || !Array.isArray(row.muted) || !Array.isArray(row.admitted))
      throw new TypeError("Missing company");
    const brought = decodeBrought(row.brought);
    const admitted = new Set(row.admitted);
    return {
      ...selectedContent(
        worldId,
        { contentHash, packId: text(row, "packId"), packVersion: text(row, "packVersion") },
        content,
        ["policies", "spaces"],
        true,
      ),
      stored,
      deadline:
        stored.clockPolicy.running && typeof row.sealed_deadline === "string"
          ? BigInt(row.sealed_deadline)
          : undefined,
      brought,
      scope: {
        tenantId,
        worldId,
        timelineId,
        spaceId: stored.spaceId,
        ...(row.watching === true && { watching: true as const }),
      },
      principalId: decodeOpaqueId(row.person, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(row.member, "WorldMembershipId"),
      personaId: decodeOpaqueId(row.persona, "WorldPersonaId"),
      privacyCeiling: decodePrivacyCeiling(JSON.parse(text(row, "ceiling"))),
      muted: new Set<string>(row.muted),
      visit: decodeRecognitionVisit(row.visit),
      present: (beside: Parameters<typeof presentPersonas>[0]) =>
        presentPersonas(beside.filter((body) => admitted.has(body.placedBy))),
      birth: (value: unknown) => storedBirth(record(value, "listed birth"), content.resources),
      replay: (value: unknown) => decodeSceneReplay(value, content, brought),
      page: (events: unknown, from: bigint) =>
        Array.from(sceneEvents(events, from), (event) => event.bytes),
    };
  });
}

type ListedPlace = Awaited<ReturnType<typeof listedPlaces>>[number];

// A failed optional read must not abort the listing transaction. Only split a
// rejected batch to isolate the unavailable world, never on a successful read.
async function companyRows(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  sql: string,
  requests: ListedWorld[],
): Promise<Record<string, unknown>[]> {
  if (!requests.length) return [];
  await client.query("SAVEPOINT company");
  try {
    const { rows } = await client.query(sql, [
      authorization.tenantId,
      authorization.principalId,
      JSON.stringify(requests),
    ]);
    const records = rows.map((value) => record(value, "listed recognition"));
    await client.query("RELEASE SAVEPOINT company");
    return records;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT company");
    await client.query("RELEASE SAVEPOINT company");
    if (requests.length === 1) return [];
    const mid = Math.floor(requests.length / 2);
    return [
      ...(await companyRows(client, authorization, sql, requests.slice(0, mid))),
      ...(await companyRows(client, authorization, sql, requests.slice(mid))),
    ];
  }
}

/** Fetch only the missing starts. A remembered fold needs fresh withdrawal evidence too. */
export async function listedRecognition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  places: { place: ListedPlace; cached: bigint | undefined }[],
) {
  const rows = await companyRows(
    client,
    authorization,
    listedSql(`SELECT checkpoint.*,
    CASE WHEN c.start_at IS NOT NULL AND checkpoint.ref IS NULL THEN ${listedFields(birthStateSql)} END AS origin,
    jsonb_build_object('from','0','events','[]'::jsonb,
      'withdrawn',ARRAY(SELECT payload->>'objectId' FROM clockgrove.events
        WHERE tenant_id=$1 AND world_id=head.world_id AND timeline_id=head.timeline_id AND event_type='visitor.withdrawn')) replay
    ${ROUTE_FROM} JOIN clockgrove_birth.world_birth_states birth USING(tenant_id,world_id,timeline_id)
    ${listedSnapshotSql}`),
    places.map(({ place, cached }) => ({
      ...place.scope,
      ...(cached === undefined && {
        start_at: place.visit!.after.toString(),
        compatible: snapshotCompatibility(place.installed.contentHash),
      }),
    })),
  );
  const byId = new Map(places.map(({ place }) => [String(place.scope.worldId), place]));
  return new Map(
    rows.map((row) => {
      const id = text(row, "worldId");
      const place = byId.get(id)!;
      return [
        id,
        async () => {
          const replay = place.replay(row.replay);
          if (!replay) throw new Error("Missing recognition evidence");
          return {
            ...replay,
            ...(row.ref != null && {
              snapshot: await listedSnapshot(row, place.installed.contentHash),
            }),
            ...(row.origin != null && { birth: place.birth(row.origin) }),
          };
        },
      ];
    }),
  );
}

/** One scene-history page per active fold, all at the listing transaction's cut. */
export async function listedPage(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  requests: { place: ListedPlace; from: bigint }[],
) {
  const rows = await companyRows(
    client,
    authorization,
    listedSql(`SELECT
    clockgrove.look_replay($1,head.world_id,head.timeline_id,head.partition_id,head.space_id,
      player.member,player.persona,c.start_at,
      least(c.start_at+${FLASHBACK_BOUNDS.catchUpEvents},state.covered_head_sequence),player.required) events
    ${ROUTE_FROM}`),
    requests.map(({ place, from }) => ({ ...place.scope, start_at: (from - 1n).toString() })),
  );
  return new Map(rows.map((row) => [text(row, "worldId"), row.events]));
}

function snapshotSql(
  watching: boolean,
  load: boolean,
  forWords: boolean,
  withWorld: boolean,
  question?: "visitorMap" | "visitorHint",
  tenant = "caller.tenant",
) {
  const evidence =
    question === "visitorMap" && !watching
      ? `ARRAY(SELECT to_jsonb(prior) FROM clockgrove.earlier_map($1,$2,$3,head.partition_id,$4,$5,$6) prior) AS earlier,`
      : question === "visitorHint"
        ? `coalesce((SELECT guest_assists FROM clockgrove.member_feed_cursors
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND principal_id=clockgrove.runtime_principal_id()),true) AS assists,
        ARRAY(SELECT to_jsonb(prior) FROM (${undoneSql("head.partition_id", "$6", "$5")}) prior) AS undone,`
        : "";
  const physical = evidence + (load ? PHYSICAL_SNAPSHOT : "");
  return `
      SELECT head.partition_id, head.space_id, stream.stream_id, head.routing_epoch::text AS routing_epoch,
        state.clock_owner_generation::text AS generation, state.revision::text AS revision,
        state.covered_head_sequence::text AS "coveredHeadSequence",
        installation.content_hash AS "packContentHash", installation.pack_id AS "packId",
        installation.pack_version AS "packVersion", installation.shop_quote_salt,
        (SELECT coalesce(jsonb_agg(muted_id),'[]') FROM clockgrove.my_player_mutes(head.tenant_id,head.world_id)) AS muted,
        CASE WHEN room.zero_health THEN (SELECT to_jsonb(fatal) FROM (
          ${fatalQuestionSql(`encode(sha256(convert_to(format($10,
            to_json(head.world_id),to_json(head.timeline_id),
            jsonb_path_query_first(state.document, 'strict $[1][*] ? (@[0] == "header")[1][1][*]
              ? (@[0] == "state")[1][1][*] ? (@[0] == "partitionId")[1][1]'),
            to_json(state.revision::text),to_json($8::text),to_json(state.covered_head_sequence::text)
          ),'UTF8')),'hex')`)}
        ) fatal) END AS fatal_question,
        (SELECT to_jsonb(asked) FROM clockgrove.asked_undo(head.world_id,$3,$4) asked) AS undo,
        (SELECT to_jsonb(asked) FROM clockgrove.asked_restart(head.world_id,$3,$4) asked) AS restart,
        ${
          watching
            ? "'[]'::jsonb"
            : `(SELECT coalesce(jsonb_agg(waited),'[]') FROM (
          ${waitedActsSql("head.tenant_id", "$6", "encode(command_bytes,'base64') AS encoded_bytes")}
        ) waited)`
        } AS waited,
        ARRAY(SELECT clockgrove.game_writing_offers(head.tenant_id,$2,$3,$4)) AS offers,
        ${forWords ? `ARRAY(SELECT to_jsonb(upload) FROM (${passedMediaSql}) upload)` : "NULL"} AS uploads,
        ${watching ? "$11::jsonb" : sceneReplaySql} AS replay,
        ${watching ? "'[]'::jsonb" : `CASE WHEN installation.content_hash=$11::jsonb->>'pack' AND $11::jsonb->>'shops'='false' THEN '[]'::jsonb ELSE clockgrove.look_shop_deeds($1,$2,$3,head.partition_id,$4,$5,$6,${LEARNED_READ_LIMIT}) END`} AS shop_deeds,
        (SELECT to_jsonb(leader) FROM clockgrove.world_leader($1,$2,$3) leader) AS leader,
        (SELECT mode FROM clockgrove.world_mode($1,$2,$3,$4)) AS world_mode,
        ${
          withWorld
            ? `coalesce((SELECT guest_assists FROM clockgrove.member_feed_cursors
           WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND principal_id=clockgrove.runtime_principal_id()),true) AS assists,
          extract(epoch FROM statement_timestamp())::text AS observed_at,
          (SELECT jsonb_build_object('pictures', pictures, 'sound', sound, 'previous', last_look) FROM clockgrove.turn_choices
           WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND principal_id=clockgrove.runtime_principal_id()) AS turn_choices,
          clockgrove.look_company($1,$2,$3,head.partition_id,$4,$5,$6) AS company,
          CASE WHEN EXISTS (SELECT FROM clockgrove.timeline_partitions other
            WHERE other.tenant_id=$1 AND other.world_id=$2 AND other.timeline_id=$3 AND other.partition_id<>head.partition_id)
            THEN ARRAY(SELECT to_jsonb(away) FROM (${playersElsewhereSql("head.partition_id")}) away)
          END AS away,
          clockgrove.may_undo($2,$3,true) AS running_undo,
          clockgrove.may_undo($2,$3,false) AS stopped_undo,
          CASE WHEN EXISTS (SELECT FROM clockgrove.undo_lines WHERE tenant_id=$1 AND world_id=$2 AND NOT branch)
            THEN $2=ANY(clockgrove.my_kept_worlds($1)) END AS restore,
          (SELECT count(DISTINCT field#>>'{1,1}')>1 FROM clockgrove.partition_state_rows body
            CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
            WHERE body.tenant_id=$1 AND body.timeline_id=$3 AND body.collection='visitor' AND field->>0='principalId'
              AND body.partition_id=(SELECT partition_id FROM clockgrove.partition_states
                WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 ORDER BY space_id COLLATE "C" LIMIT 1)) AS shared,`
            : ""
        }
        room.anchor,
        ${lookWaitSql} AS play_wait,
        ARRAY(SELECT clockgrove.read_game_writings(head.tenant_id,$2,$3,$4,room.anchor)
          WHERE room.anchor IS NOT NULL) AS inscriptions,
        clockgrove.look_hearing($1,$2,$3,head.partition_id,$4,$5,$6,state.covered_head_sequence,$7) AS heard,
        (SELECT to_jsonb(position) FROM (
          ${scenePositionSql("$2", "$3", "head.partition_id", "$4", "$6", "$5")}
        ) position) AS position,
        recognition.visit AS visit,
        (SELECT coalesce(jsonb_agg(field#>>'{1,1}'),'[]')
          FROM clockgrove.partition_state_rows body
          CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
          WHERE body.tenant_id=head.tenant_id AND body.timeline_id=head.timeline_id
            AND body.partition_id=head.partition_id AND body.collection='visitor' AND field->>0='placedBy'
            AND clockgrove.visitor_authorized($1,$2,$3,head.partition_id,$4,$5,$6,NULL,field#>>'{1,1}',$7)
        ) AS admitted,
        clockgrove.world_unattended(head.tenant_id,head.world_id) AS unattended,
        ${SEALED_DEADLINE_SQL}
        ${physical}
        state.continuation, state.continuation_hash, state.continuation_command_id,
        policy.*,
        clockgrove.visitor_authorized($1,$2,$3,head.partition_id,$4,$5,$6,NULL,NULL,$7) AS allowed,
        ${BROUGHT_SNAPSHOT} AS brought
      ${ROUTE_FROM}
      JOIN clockgrove_birth.pack_installations installation USING (tenant_id,world_id)
      LEFT JOIN clockgrove_birth.world_birth_states birth USING (tenant_id,world_id,timeline_id)
      ${RECOGNITION_VISIT}
      CROSS JOIN LATERAL (SELECT ${CLOCK_POLICY_COLUMNS} OFFSET 0) policy
      LEFT JOIN LATERAL (
        ${
          watching
            ? `SELECT convert_from(r.content,'UTF8')::jsonb->>'entrySpaceId' AS anchor, false AS zero_health
          FROM clockgrove_birth.pack_artifact_resources r
          WHERE r.tenant_id=installation.tenant_id AND r.pack_id=installation.pack_id
            AND r.pack_version=installation.pack_version AND r.resource_kind='policies'
            AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy'`
            : `SELECT field#>>'{1,1}' AS anchor,
          jsonb_path_exists(body.value, 'strict $[1][*] ? (@[0] == "needs")[1][1][*]
            ? (@[0] == "health" && @[1][1] == "0")') AS zero_health
        FROM clockgrove.partition_state_rows body
        CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
        WHERE body.tenant_id=head.tenant_id AND body.timeline_id=head.timeline_id
          AND body.partition_id=head.partition_id AND body.collection='visitor' AND body.row_key=$8
          AND field->>0='spaceId' AND field#>>'{1,0}'='string'`
        }
      ) room ON true
      WHERE head.tenant_id=${tenant} AND head.tenant_id=$1 AND head.world_id=$2
        AND head.timeline_id=$3 AND head.space_id=$4 AND timeline.kind<>'branch'`;
}

/** A single request's speculative live read. Only the matching authorized visitor
 * can consume it, and only after the place confirms no clock work was due. */
export class VisitorQuestion {
  constructor(readonly name: "visitorMap" | "visitorGames" | "visitorPlot" | "visitorHint") {}
  private row?: Record<string, unknown>;
  /** The revision the place stood at once its due work was done, asked after the row was read. */
  current?: bigint;
  played = false;

  statement(check: string) {
    const evidence =
      this.name === "visitorGames" || this.name === "visitorPlot" ? undefined : this.name;
    const fields: Record<string, string> = {
      1: "$3",
      2: "$4",
      3: "$5",
      4: "admitted_visitor.home",
      5: "admitted_visitor.member_id",
      6: "admitted_visitor.persona",
      7: "$10",
      8: "admitted_visitor.body_key",
      9: "$11",
      10: "$12",
      11: "$13",
    };
    const select = snapshotSql(
      false,
      true,
      false,
      false,
      evidence,
      "admitted_visitor.tenant",
    ).replace(/\$(\d+)/gu, (_, index: string) => fields[index]!);
    return `WITH checked AS MATERIALIZED (${check}),
      player AS MATERIALIZED (
        SELECT $3::text AS tenant, facts#>>'{membership,player_id}' AS person,
          facts#>>'{membership,player_membership}' AS member_id,
          facts#>>'{membership,player_persona}' AS persona,
          set_config('app.principal_id',facts#>>'{membership,player_id}',true),
          set_config('app.privacy_ceiling',facts#>>'{membership,privacy_ceiling}',true)
        FROM checked WHERE facts->>'refusal' IS NULL
          AND facts#>>'{membership,banned_at}' IS NULL
          AND facts#>>'{membership,player_banned}' IS DISTINCT FROM 'true'
          AND facts#>>'{membership,player_id}' IS NOT NULL
          AND facts#>'{membership,grants}' ? 'runtime:world-command'
          AND facts#>'{membership,privacy_ceiling,allowedCategories}' ? 'public_scene'
      ), admitted_visitor AS MATERIALIZED (
        SELECT *, coalesce(clockgrove.home_of_space(tenant,$4,$6),$6) AS home,
          format('[%s,%s,%s]',to_json(person),to_json(member_id),to_json(persona)) AS body_key
        FROM player
      )
      SELECT checked.facts, admitted_visitor.body_key, question.* FROM checked
        LEFT JOIN admitted_visitor ON true LEFT JOIN LATERAL (
          ${select} OFFSET 0
        ) question ON true`;
  }

  parameters() {
    return [visitorCommandGrant("visitor.join"), CLOCK_POLICY_CHANGED, fatalSceneFormat, "{}"];
  }

  prepare(row: Record<string, unknown> | undefined) {
    if (row?.allowed === true) this.row = row;
  }

  home(scope: RuntimeAuthorizationScope, principalId: string) {
    const row = this.row;
    if (!row || typeof row.space_id !== "string") return;
    const facts = row.facts as { membership: Record<string, string> };
    const m = facts.membership;
    if (
      m.tenant_id === scope.tenantId &&
      m.world_id === scope.worldId &&
      m.timeline_id === scope.timelineId &&
      m.space_id === scope.spaceId &&
      m.player_id === principalId
    )
      return decodeOpaqueId(row.space_id, "SpaceId");
    return;
  }

  take(scope: RuntimeAuthorizationScope, player: string) {
    const row = this.row;
    delete this.row;
    if (
      this.current === undefined ||
      row?.revision !== this.current.toString() ||
      row.body_key !== player ||
      row.space_id !== scope.spaceId
    )
      return;
    const { membership } = row.facts as { membership: Record<string, string> };
    if (
      membership.tenant_id === scope.tenantId &&
      membership.world_id === scope.worldId &&
      membership.timeline_id === scope.timelineId
    )
      return row;
    return;
  }
}

/** The same ready route, either read alone or projected alongside the owner’s cold thread. */
export function readyRuntimeSql(source: "standalone" | "talk") {
  const [tenant, world, timeline, space] =
    source === "talk" ? ["caller.tenant", "$1", "$2", "$3"] : ["$1", "$2", "$3", "$4"];
  return `SELECT partition.partition_id, partition.routing_epoch::text, partition.head_sequence::text,
                stream.stream_id, timeline.kind
           FROM clockgrove.worlds AS world
           JOIN clockgrove.timelines AS timeline
             ON timeline.tenant_id = world.tenant_id AND timeline.world_id = world.world_id
           JOIN clockgrove.timeline_partitions AS partition
             ON partition.tenant_id = timeline.tenant_id
            AND partition.world_id = timeline.world_id
            AND partition.timeline_id = timeline.timeline_id
           JOIN clockgrove.streams AS stream
             ON stream.tenant_id = partition.tenant_id
            AND stream.world_id = partition.world_id
            AND stream.timeline_id = partition.timeline_id
            AND stream.partition_id = partition.partition_id
            AND stream.space_id = partition.space_id
          WHERE world.tenant_id = ${tenant} AND world.world_id = ${world}
            AND timeline.timeline_id = ${timeline} AND partition.space_id = ${space}
            AND world.lifecycle_status = 'ready' AND timeline.state = 'active'
          ORDER BY stream.stream_id
          LIMIT 1`;
}

/** Request-scoped reads of canonical placement, live state and immutable installed resources. */
export class PostgreSqlWorldOwnerReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly branches?: Pick<PostgreSqlBranchTimelines, "readBase">,
    readonly historyArtifacts?: ArtifactStore,
    readonly playerKeys?: () => Promise<import("@clockgrove/application").KeyEncryptionKeys>,
  ) {}

  /** Directions can recall the player's own observations even when the walk was taken back. */
  undoneVisits(
    authorization: RuntimeAuthorizationContext,
    scope: Parameters<typeof authorizeReader>[2],
  ) {
    return withClientTransaction(this.client, { authorization }, async () => {
      await authorizeReader(this.client, authorization, scope);
      const { rows } = await this.client.query(undoneSql("$4", "$5", "$6"), [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        scope.personaId,
        scope.worldMembershipId,
      ]);
      return decodeUndone(rows);
    });
  }

  /** The world system principal (0017), reconstructed from an installed ready scope without a session. */
  autonomousAuthorization(
    scope: RuntimeAuthorizationScope,
  ): Promise<RuntimeAuthorizationContext | undefined> {
    return withClientTransaction(this.client, { begin: "BEGIN READ ONLY" }, () =>
      resolveAutonomousAuthorization(this.client, scope),
    );
  }

  /**
   * One short transaction for alarm planning and an advance: the autonomous principal, then under
   * it the clock row, fenced by `ownerGeneration`, and the next deadline through the due index. Only
   * alarm planning also reads the earliest wall deadline from the game header. `undefined` without a ready clock principal.
   */
  clockOwner(
    scope: RuntimeAuthorizationScope,
    ownerGeneration?: bigint,
    rules?: {
      readonly executionEnabled: boolean;
      readonly authority?: RuntimeAuthorizationContext;
    },
    correlationId?: RuntimeAuthorizationContext["correlationId"],
    planningAlarm = false,
    claim?: {
      id: string;
      retry: boolean;
      held: { route: string; seat: string | null } | undefined;
      load: boolean;
      acquired: (
        generation: bigint,
        state: ClockOwnerState,
        town: boolean,
        empty: boolean,
        snapshot?: Record<string, unknown>,
      ) => void;
    },
  ): Promise<ClockOwnerState | undefined> {
    const load = claim?.load && !scope.timelineId.startsWith("branch:");
    const query = `SELECT head.partition_id, head.space_id, stream.stream_id,
                head.routing_epoch::text AS routing_epoch,
                ${planningAlarm ? GAME_DEADLINE_SQL : ""}
                state.revision::text AS revision,
                greatest(state.clock_admitted_horizon, state.simulation_time)::text AS horizon,
                state.catch_up_run_id IS NOT NULL AS catch_up,
                state.clock_owner_generation::text AS generation,
                state.continuation_command_id IS NOT NULL AS continuation,
                CASE WHEN timeline.kind='branch' THEN NOT clockgrove.admit_preview_activity(head.tenant_id,head.world_id,head.timeline_id) ELSE false END AS preview_stopped,
                ${CLOCK_POLICY_COLUMNS},
                ${
                  rules === undefined
                    ? ""
                    : `CASE WHEN head.head_sequence > coalesce(cursor.covered_sequence, state.fork_head_sequence, 0)
                   OR (cursor.carry ? 'held' AND state.continuation_command_id IS NULL)
                   OR ($5 AND EXISTS (SELECT 1 FROM clockgrove.rule_firings firing
                         WHERE (firing.tenant_id, firing.world_id, firing.timeline_id, firing.partition_id) =
                               (head.tenant_id, head.world_id, head.timeline_id, head.partition_id)
                           AND firing.disposition = 'pending'))
                   THEN head.head_sequence::text END AS unsettled_rule_head,`
                }

                least(state.next_process_due_at, ${STANDING_DUE}, (SELECT schedule.due_at FROM clockgrove.partition_schedules AS schedule
                  WHERE schedule.tenant_id = state.tenant_id
                    AND schedule.timeline_id = state.timeline_id
                    AND schedule.partition_id = state.partition_id
                    AND schedule.status = 'pending'
                  ORDER BY ${DUE_ORDER} LIMIT 1))::text AS next_due_at
           ${ROUTE_FROM}
           ${
             rules === undefined
               ? ""
               : `LEFT JOIN clockgrove.rule_pass_cursors cursor
             USING (tenant_id, world_id, timeline_id, partition_id)`
           }
           LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
          WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3 AND head.space_id = $4`;
    const args = [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId];
    const decode = (
      result: { readonly rows: readonly unknown[] },
      authorization: RuntimeAuthorizationContext,
    ): ClockOwnerState => {
      if (result.rows.length !== 1) throw new JournalRouteNotFoundError(scope.spaceId);
      const row = record(result.rows[0], "clock owner");
      const generation = BigInt(text(row, "generation"));
      if (ownerGeneration !== undefined && ownerGeneration !== generation)
        throw new JournalRevisionConflictError("owner-generation", ownerGeneration, generation);
      const nextDueAt = row.next_due_at;
      return {
        ...routeOf(row),
        ...(row.catch_up === true && { catchUp: true as const }),
        ...(typeof row.sealed_deadline === "string" && {
          sealedDeadline: BigInt(row.sealed_deadline),
        }),
        ...(typeof row.game_deadline === "string" && { gameDeadline: BigInt(row.game_deadline) }),
        authorization,
        ...(typeof row.unsettled_rule_head === "string"
          ? { unsettledRuleHead: BigInt(row.unsettled_rule_head) }
          : {}),
        ...(row.preview_stopped === true ? { previewStopped: true as const } : {}),
        policy: clockPolicyOf(row),
        simulationTime: BigInt(text(row, "simulation_time")),
        revision: BigInt(text(row, "revision")),
        horizon: BigInt(text(row, "horizon")),
        continuation: row.continuation === true,
        nextDueAt: typeof nextDueAt === "string" ? BigInt(nextDueAt) : null,
      };
    };
    if (claim)
      return withClientStatement(
        this.client,
        `SELECT state.principal, state.claimed_generation, state.seat, state.accepted, state.empty_line,
                state.snapshot, ${GAME_DEADLINE_SQL}
                CASE WHEN timeline.kind='branch' THEN NOT clockgrove.admit_preview_activity($1,$2,$3)
                     ELSE false END AS preview_stopped,
                clockgrove.world_unattended($1,$2) IS NULL AS town
           FROM clockgrove.claim_alarm($1,$2,$3,$4,$5,$6,$7,$8,$9) state
           CROSS JOIN LATERAL (SELECT state.kind) timeline`,
        [...args, claim.id, claim.held?.route ?? null, claim.held?.seat ?? null, claim.retry, load],
      ).then(({ rows }) => {
        if (!rows.length) return undefined;
        const row = record(rows[0], "claim");
        const generation = BigInt(text(row, "claimed_generation"));
        if (claim.held && row.seat !== claim.held.seat)
          throw new OwnerSeatTakenError(
            claim.held.route,
            row.seat === null ? null : text(row, "seat"),
          );
        if (row.accepted !== true)
          throw new JournalRevisionConflictError("owner-generation", generation - 1n, generation);
        const { physical, ...snapshot } = record(row.snapshot, "claimed clock");
        const state = decode(
          {
            rows: [
              {
                ...snapshot,
                preview_stopped: row.preview_stopped,
                game_deadline: row.game_deadline,
                sealed_deadline: row.sealed_deadline,
              },
            ],
          },
          {
            tenantId: scope.tenantId,
            principalId: decodeOpaqueId(row.principal, "PrincipalId"),
            privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          },
        );
        claim.acquired(
          generation,
          state,
          row.town === true,
          row.empty_line === true,
          load ? { ...snapshot, ...record(physical, "claimed place") } : undefined,
        );
        return state;
      });
    // A live place already holds the system authorization. Check it is still the
    // ready principal in the same protected statement as the clock and rule head.
    if (rules?.authority) {
      const auth = rules.authority;
      return authorizedRead(
        this.client,
        auth,
        query +
          " AND head.tenant_id=caller.tenant AND clockgrove.resolve_ready_clock_principal($1,$2,$3,$4)=$6",
        [...args, rules.executionEnabled, auth.principalId],
      ).then((result) => (result.rows.length ? decode(result, auth) : undefined));
    }
    return withClientTransaction(
      this.client,
      correlationId === undefined ? {} : { settings: { application_name: correlationId } },
      async () => {
        const resolved = await resolveAutonomousAuthorization(this.client, scope);
        const authorization =
          resolved === undefined
            ? undefined
            : { ...resolved, ...(correlationId === undefined ? {} : { correlationId }) };
        if (authorization === undefined) return undefined;
        await installAuthorization(this.client, authorization);
        return decode(
          await this.client.query(query, [
            ...args,
            ...(rules === undefined ? [] : [rules.executionEnabled]),
          ]),
          authorization,
        );
      },
    );
  }

  /**
   * The clock a player's wait left once it had ended: the last of its own change and the next one,
   * which is still the wait's when something roused them. `undefined` for a command that is no wait.
   * The whole record is read: a wait since taken back answers as it did.
   */
  async waitedClock(
    authorization: RuntimeAuthorizationContext,
    { tenantId, worldId, timelineId }: RuntimeAuthorizationScope,
    commandId: string,
  ): Promise<TimelineClockPolicy | undefined> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () =>
        (await waitClocks(this.client, { tenantId, worldId, timelineId }, [commandId])).get(
          commandId,
        ),
    );
  }

  /** Points and game results earned while the wait's time passed, in journal order even after undo. */
  async waitedGameFacts(
    authorization: RuntimeAuthorizationContext,
    { tenantId, worldId, timelineId }: RuntimeAuthorizationScope,
    commandId: string,
    through: bigint,
    releasedBy = commandId,
  ) {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const facts = await waitFacts(this.client, { tenantId, worldId, timelineId }, [
          { commandId, through: through.toString(), releasedBy },
        ]);
        return facts.map(({ fact, player }) => ({ fact, player }));
      },
    );
  }

  /** Attendance, news and (only for a turn watch) the games that can satisfy it. */
  async alarmRest(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    news: readonly string[],
    rounds: readonly string[],
  ) {
    const { rows } = await authorizedRead(
      this.client,
      authorization,
      `
    SELECT alone,
      CASE WHEN alone THEN clockgrove.world_awaits_news(caller.tenant,$1,$3) END AS waiting,
      CASE WHEN alone THEN clockgrove.world_awaits_news(caller.tenant,$1,$4) END AS other,
      CASE WHEN alone THEN (SELECT convert_from(r.content,'UTF8')::jsonb
        FROM clockgrove_birth.pack_installations i JOIN clockgrove_birth.pack_artifact_resources r USING(tenant_id,pack_id,pack_version)
        WHERE i.tenant_id=caller.tenant AND i.world_id=$1 AND r.resource_kind='policies'
        AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy') END AS policy,
      CASE WHEN alone THEN (SELECT jsonb_agg(jsonb_path_query_first(document,'strict ${OPEN_GAMES_PATH}'))
        FROM clockgrove.partition_states WHERE tenant_id=caller.tenant AND world_id=$1 AND timeline_id=$2) END AS games
    FROM clockgrove.world_unattended(caller.tenant,$1) AS alone`,
      [scope.worldId, scope.timelineId, news, rounds],
    );
    const row = record(rows[0], "rest");
    const alone = row.alone === null ? null : row.alone === true;
    if (!alone || row.waiting !== true || row.other === true) return alone && row.waiting !== true;
    const games = (row.games as unknown[]).flatMap((value) =>
      value === null ? [] : (decodeCanonicalNode(value) as GamesState["open"]),
    );
    return { games, policy: row.policy };
  }

  /** The games open in any place of the world, without the rest of the places' state documents. */
  async openGames(
    authorization: RuntimeAuthorizationContext,
    { tenantId, worldId, timelineId }: Omit<RuntimeAuthorizationScope, "spaceId">,
  ): Promise<GamesState["open"]> {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT jsonb_path_query_first(document, 'strict ${OPEN_GAMES_PATH}') AS open
           FROM clockgrove.partition_states
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3`,
          [tenantId, worldId, timelineId],
        ),
    );
    return (rows as { open: unknown }[]).flatMap(({ open }) =>
      open === null ? [] : (decodeCanonicalNode(open) as GamesState["open"]),
    );
  }

  /**
   * The space whose partition runs the place `scope` names a room of, as the installed pack divides the
   * world: that room itself in a world of one place or a preview, which is asked for by its places'
   * first rooms, and `undefined` where no pack is installed.
   */
  async home(
    authorization: RuntimeAuthorizationContext,
    { tenantId, worldId, timelineId, spaceId }: RuntimeAuthorizationScope,
  ): Promise<SpaceId | undefined> {
    if (timelineId.startsWith("branch:")) return spaceId;
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query("SELECT clockgrove.home_of_space($1, $2, $3) AS home", [
          tenantId,
          worldId,
          spaceId,
        ]),
    );
    const { home } = record(rows[0], "home of a space");
    return home === null ? undefined : decodeOpaqueId(home, "SpaceId");
  }

  /** Where a room without a partition of its own is run; refused when that is nowhere else. */
  private async homeScope(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
  ): Promise<RuntimeAuthorizationScope> {
    const home = await this.home(authorization, scope);
    if (home === undefined || home === scope.spaceId)
      throw new JournalRouteNotFoundError(scope.spaceId);
    return { ...scope, spaceId: home };
  }

  /**
   * The placement of the space, or of the place it is a room of, under `authorization`, without its
   * state document or schedule queue.
   */
  async route(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    requireLive = false,
    forWords?: false | ((context: WordContext) => void),
    known?: Pick<RecognitionHint, "partition" | "pack" | "sequence"> & {
      names: ReadonlySet<string>;
    },
    visitor?: { worldMembershipId: string; personaId: string },
    confirm?: string,
  ): Promise<WorldOwnerRoute> {
    const stored = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT head.partition_id, head.space_id, stream.stream_id,
                head.routing_epoch::text AS routing_epoch${
                  forWords === undefined
                    ? ""
                    : `,
                CASE WHEN $6::text=head.partition_id AND $7::text=installation.content_hash
                    AND $8::bigint <= state.covered_head_sequence
                  THEN $8::bigint = state.covered_head_sequence OR (
                    NOT EXISTS (SELECT FROM clockgrove.taken_back
                      WHERE tenant_id=$1 AND timeline_id=$3 AND partition_id=head.partition_id
                        AND through_sequence>$8)
                    AND NOT EXISTS (SELECT FROM clockgrove.journal_events events
                      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=head.partition_id
                        AND space_id=$4 AND event_type='VisitorTransition'
                        AND partition_sequence>$8 AND partition_sequence<=state.covered_head_sequence
                        AND principal_id=clockgrove.runtime_principal_id()
                        AND (payload->>'kind'='joined' OR payload->>'crossing'='arrives'))
                  ) END AS same_visit,
                CASE WHEN $5 THEN (${wordHistorySql}) END AS word_history,
                CASE WHEN $5 THEN state.revision::text END AS words_revision,
                CASE WHEN $5 AND NOT EXISTS (SELECT FROM clockgrove.world_mode($1,$2,$3,$4) WHERE mode IN ('read_only','paused')) THEN jsonb_build_object(
                  'packId',installation.pack_id,'packVersion',installation.pack_version,
                  'contentHash',installation.content_hash,'shopQuoteSalt',installation.shop_quote_salt
                ) END AS installation,
                CASE WHEN $5 THEN ARRAY(SELECT to_jsonb(upload) FROM (${passedMediaSql}) upload) END AS uploads`
                }
           ${ROUTE_FROM}
           ${forWords === undefined ? "" : "JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)"}
          WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3 AND head.space_id = $4
            ${requireLive ? "AND EXISTS (SELECT 1 FROM clockgrove.timelines t WHERE t.tenant_id=head.tenant_id AND t.world_id=head.world_id AND t.timeline_id=head.timeline_id AND t.kind='live')" : ""}`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            ...(forWords === undefined
              ? []
              : [
                  !!forWords,
                  known?.partition ?? null,
                  known?.pack ?? null,
                  known?.sequence ?? null,
                  visitor?.worldMembershipId ?? null,
                  visitor?.personaId ?? null,
                  confirm ?? null,
                ]),
          ],
        );
        if (result.rows.length === 0) return undefined;
        if (result.rows.length !== 1) throw new JournalRouteNotFoundError(scope.spaceId);
        const row = record(result.rows[0], "owner route");
        if (forWords && row.installation)
          forWords({
            wordHistory: Object.fromEntries(
              Object.entries(record(row.word_history, "word history")).filter(
                ([, value]) => value !== null,
              ),
            ),
            revision: text(row, "words_revision"),
            ...(known && row.same_visit === true && { introductions: [...known.names] }),
            installation: {
              ...(row.installation as ActInstallation),
              tenantId: scope.tenantId,
              worldId: scope.worldId,
              principalId: authorization.principalId,
            },
            passed: decodeUploads(row.uploads),
          });
        return routeOf(row);
      },
    );
    if (stored !== undefined) return stored;
    const base = await this.branches?.readBase(authorization, scope);
    if (!base)
      return this.route(authorization, await this.homeScope(authorization, scope), requireLive);
    const { partitionId, spaceId, streamId, routingEpoch } = base;
    return { partitionId, spaceId, streamId, routingEpoch };
  }

  /** One live-place snapshot. A stale glance is discarded in full and the loading
   * form repeats every mutable read under the same membership lock as its rows. */
  async lookSnapshot(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    member: Pick<VisitorLooker, "worldMembershipId" | "personaId">,
    watching: boolean,
    load: boolean,
    onPack: (held: boolean) => void,
    forWords = false,
    withWorld = false,
    known?: { pack: string; dark?: readonly string[]; shops: boolean },
    recognition?: RecognitionHint,
    delivery?: LookDelivery,
    question?: "visitorMap" | "visitorHint",
    admission?: VisitorQuestion,
  ) {
    assertReader(authorization, scope);
    const player = visitorKey({ ...member, principalId: authorization.principalId });
    const prepared = !watching && load && !delivery ? admission?.take(scope, player) : undefined;
    const { rows } = prepared
      ? { rows: [prepared] }
      : await authorizedRead(
          this.client,
          authorization,
          snapshotSql(watching, load, forWords, withWorld, question),
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            member.worldMembershipId,
            member.personaId,
            watching ? "runtime:world-observe" : visitorCommandGrant("visitor.join"),
            player,
            CLOCK_POLICY_CHANGED,
            fatalSceneFormat,
            JSON.stringify({ ...known, recognition, delivery: deliveryHint(delivery) }),
          ],
          delivery && deliverLook(delivery, load, watching),
        );
    if (!rows.length) return undefined;
    if (rows.length !== 1) throw new JournalRouteNotFoundError(scope.spaceId);
    const row = record(rows[0], "place look");
    if (row.allowed !== true)
      throw new AuthorizationRefusedError("You do not have permission to visit this world.");
    const route = routeOf(row);
    const ownerGeneration = BigInt(text(row, "generation"));
    const clockPolicy = clockPolicyOf(row);
    const pack = {
      packId: text(row, "packId"),
      packVersion: text(row, "packVersion"),
      contentHash: text(row, "packContentHash"),
      ...(row.shop_quote_salt != null && { shopQuoteSalt: text(row, "shop_quote_salt") }),
    };
    onPack(heldContent(pack.contentHash) !== undefined);
    const content = await contentFor(this.client, scope.tenantId, pack, authorization);
    let stored: HydratedWorldOwner | undefined;
    if (load) {
      if (!Array.isArray(row.schedules)) throw new TypeError("Missing place schedules");
      stored = {
        ...route,
        ...decodeLockedPartitionState(
          row,
          row.schedules.map(decodePendingScheduleRow),
          decodeContinuationRow(row),
          row.cognition == null ? undefined : decodePartitionCognitionRow(row.cognition),
        ),
        clockPolicy,
      };
      rememberRows(scope, stored, {
        ownerGeneration,
        document: row.document,
        rows: row.rows,
        stateHash: text(row, "stateHash"),
        documentHash: text(row, "documentHash"),
      });
    }
    if (!Array.isArray(row.muted) || !row.muted.every((id) => typeof id === "string"))
      throw new TypeError("Missing listener mutes");
    if (!Array.isArray(row.offers) || !row.offers.every((id) => typeof id === "string"))
      throw new TypeError("Missing game writing offers");
    if (
      !Array.isArray(row.inscriptions) ||
      !row.inscriptions.every((line) => typeof line === "string")
    )
      throw new TypeError("Missing game inscriptions");
    const hearing = record(row.heard, "hearing");
    if (!Array.isArray(hearing.changes)) throw new TypeError("Missing listener changes");
    if (!Array.isArray(row.admitted) || !row.admitted.every((id) => typeof id === "string"))
      throw new TypeError("Missing visitor rights");
    const admitted = new Set<string>(row.admitted);
    if (row.unattended !== null && typeof row.unattended !== "boolean")
      throw new TypeError("Missing world attendance");
    if (!Array.isArray(row.waited)) throw new TypeError("Missing waited acts");
    if (!Array.isArray(row.brought)) throw new TypeError("Missing brought things");
    const brought = decodeBrought(row.brought);
    const crossing = row.company == null ? undefined : record(row.company, "company");
    const company = crossing && Array.isArray(crossing.members) && decodeParty(crossing.members);
    const elsewhere =
      company && Array.isArray(row.away)
        ? {
            ...decodePlayersElsewhere(row.away, authorization.principalId),
            company,
            memberships: company.get(authorization.principalId) ?? [],
          }
        : undefined;
    const leader = row.leader == null ? null : record(row.leader, "world leader");
    const continuation = decodeContinuationRow(row);
    const passed = forWords ? decodeUploads(row.uploads) : undefined;
    return {
      viewFor: (watch: Pick<VisitorLooker, "watchesFrom">) =>
        stored && {
          ...visitorView(
            stored.document.state,
            { ...watch, ...member, principalId: authorization.principalId },
            brought,
          ),
          brought,
        },
      earlier: Array.isArray(row.earlier) ? decodeEarlierPlaces(row.earlier) : undefined,
      hint:
        question === "visitorHint" && Array.isArray(row.undone)
          ? { assists: row.assists === true, undone: decodeUndone(row.undone), activity: admission }
          : undefined,
      passed,
      recorded: row.recorded === true || row.saved === true,
      saved: row.saved === true,
      opening: typeof row.saved_opening === "string" ? row.saved_opening : undefined,
      news: delivery?.news ? decodeLookNews(row, content, brought) : undefined,
      readiness: {
        unattended: row.unattended,
        sealedDeadline:
          clockPolicy.running && typeof row.sealed_deadline === "string"
            ? BigInt(row.sealed_deadline)
            : undefined,
      },
      ...(continuation && {
        continuation: {
          commandId: continuation.commandId,
          record: decodeWorldContinuation(continuation),
        },
      }),
      requests: {
        leader: leader && {
          id: text(leader, "id"),
          name: text(leader, "name"),
          self: leader.self === true,
        },
        mode: text(row, "world_mode"),
        world: withWorld
          ? {
              assists: row.assists === true,
              turnChoices: {
                observedAt: text(row, "observed_at"),
                ...((row.turn_choices as {
                  pictures: boolean;
                  sound: boolean;
                  previous?: unknown;
                } | null) ?? {
                  pictures: false,
                  sound: false,
                }),
              },
              undo: (clockRunsOnItsOwn(clockPolicy) ? row.running_undo : row.stopped_undo) === true,
              restore: row.restore === null ? undefined : row.restore === true,
              admitted,
              roster: (visitors: WorldVisitors) => lookRoster(visitors, admitted),
              elsewhere,
              shared: row.shared === true,
              roles: new Map(
                Object.entries((crossing?.roles ?? {}) as Record<string, string[] | null>),
              ),
            }
          : undefined,
        replay: watching ? undefined : decodeSceneReplay(row.replay, content, brought),
        shopDeeds: decodeShopDeeds(row.shop_deeds),
        playWait: decodeLookWait(row.play_wait, clockPolicy, player),
        writingOffers: row.offers as string[],
        writings: {
          room: row.anchor === null ? null : text(row, "anchor"),
          words: row.inscriptions as string[],
        },
        present: (beside: Parameters<typeof presentPersonas>[0]) =>
          presentPersonas(beside.filter((body) => admitted.has(body.placedBy))),
        visit: decodeRecognitionVisit(row.visit),
        doorSequence: text(hearing, "door"),
        heard: decodeHeard(hearing.changes, { ...member, principalId: authorization.principalId }),
        position: decodeScenePosition(row.position),
        muted: new Set<string>(row.muted),
        questions: decodeQuestions(row.undo, row.restart),
        fatalQuestion: decodeFatalQuestion(row.fatal_question),
        waited: await openWaitedActs(
          this.client,
          authorization,
          scope.worldId,
          row.waited,
          this.playerKeys,
        ),
      },
      ...route,
      ownerGeneration,
      clockPolicy,
      stored,
      brought,
      revision: BigInt(text(row, "revision")),
      headSequence: BigInt(text(row, "coveredHeadSequence")),
      ...selectedContent(
        scope.worldId,
        pack,
        content,
        withWorld ? ["policies", "spaces", "archetypes"] : ["policies", "spaces"],
        true,
      ),
    };
  }

  /**
   * Where the space's partition stands and the pack it runs, without its rows, to compare with a place
   * an owner keeps; `undefined` when `authorization` reads no such partition.
   */
  async head(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
  ): Promise<
    | (WorldOwnerRoute & {
        readonly ownerGeneration: bigint;
        readonly revision: bigint;
        readonly headSequence: bigint;
        readonly packContentHash: string;
      })
    | undefined
  > {
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT head.partition_id, head.space_id, stream.stream_id, head.routing_epoch::text AS routing_epoch,
                state.clock_owner_generation::text AS generation, state.revision::text AS revision,
                state.covered_head_sequence::text AS head, installation.content_hash AS pack
           ${ROUTE_FROM}
           JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
          WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3 AND head.space_id = $4`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
        ),
    );
    if (rows.length !== 1) return undefined;
    const row = record(rows[0], "partition head");
    return {
      ...routeOf(row),
      ownerGeneration: BigInt(text(row, "generation")),
      revision: BigInt(text(row, "revision")),
      headSequence: BigInt(text(row, "head")),
      packContentHash: text(row, "pack"),
    };
  }

  /** The space's committed partition revision under `authorization`. */
  async revision(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
  ): Promise<bigint> {
    const stored = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT state.revision::text AS revision
           ${ROUTE_FROM}
          WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3 AND head.space_id = $4`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
        );
        if (result.rows.length === 0) return undefined;
        if (result.rows.length !== 1) throw new JournalRouteNotFoundError(scope.spaceId);
        return BigInt(text(record(result.rows[0], "partition revision"), "revision"));
      },
    );
    if (stored !== undefined) return stored;
    const base = await this.branches?.readBase(authorization, scope);
    if (!base) return this.revision(authorization, await this.homeScope(authorization, scope));
    return base.revision;
  }

  isTenantMember(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
  ): Promise<boolean> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT principal_id FROM clockgrove.tenant_principals
          WHERE tenant_id = $1 AND principal_id = $2`,
          [scope.tenantId, authorization.principalId],
        );
        return result.rows.length === 1;
      },
    );
  }

  /**
   * Tenant membership and, given the caller's external identity, the stamp a remembered world
   * authority is checked against (#1970); without one, or without a stamp, nothing is remembered.
   */
  callerStanding(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    externalIdentityId?: string,
  ): Promise<{ readonly tenantMember: boolean; readonly standing?: string }> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT EXISTS (SELECT 1 FROM clockgrove.tenant_principals
                         WHERE tenant_id = $1 AND principal_id = $2) AS tenant_member,
                ${externalIdentityId === undefined ? "NULL::text" : "clockgrove.caller_membership_stamp($1, $3, $4, $5, $2, $6)"} AS standing`,
          externalIdentityId === undefined
            ? [scope.tenantId, authorization.principalId]
            : [
                scope.tenantId,
                authorization.principalId,
                scope.worldId,
                scope.timelineId,
                scope.spaceId,
                externalIdentityId,
              ],
        );
        const row = record(result.rows[0], "caller standing");
        const standing = typeof row.standing === "string" ? row.standing : undefined;
        return {
          tenantMember: row.tenant_member === true,
          ...(standing === undefined ? {} : { standing }),
        };
      },
    );
  }

  isReady(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
  ): Promise<boolean> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT lifecycle_status FROM clockgrove.worlds WHERE tenant_id = $1 AND world_id = $2`,
          [scope.tenantId, scope.worldId],
        );
        return (
          result.rows.length === 1 && record(result.rows[0], "world").lifecycle_status === "ready"
        );
      },
    );
  }

  /** What visitors deleted from this timeline or the one it branched from. */
  withdrawnThings(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
  ): Promise<ReadonlySet<string>> {
    return withdrawnThings(this.client, authorization, scope);
  }

  /**
   * What the journal tells of when the space's time reached `time`: each change of its clock, oldest
   * first, from the last one written by `since`, and when the first event at or after `time` was
   * written, if one was.
   */
  async clockHistory(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    partitionId: PartitionId,
    time: bigint,
    since: Date,
  ): Promise<{
    readonly changes: readonly { readonly policy: TimelineClockPolicy; readonly writtenAt: Date }[];
    readonly eventAt: Date | undefined;
  }> {
    const at = [scope.tenantId, scope.timelineId, partitionId];
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const changes = await this.client.query(
          `SELECT payload -> 'clockPolicy' AS policy, recorded_at FROM clockgrove.events
          WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3 AND event_type = 'ClockPolicyChanged'
            AND partition_sequence >= coalesce((SELECT max(partition_sequence) FROM clockgrove.events
              WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
                AND event_type = 'ClockPolicyChanged' AND recorded_at <= $4), 0)
          ORDER BY partition_sequence`,
          [...at, since],
        );
        const events = await this.client.query(
          `SELECT recorded_at FROM clockgrove.events
          WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3 AND simulation_time >= $4
            AND privacy_class = 'public_scene'
          ORDER BY simulation_time, partition_sequence LIMIT 1`,
          [...at, time.toString()],
        );
        const [first] = events.rows as { recorded_at: string }[];
        return {
          changes: (changes.rows as { policy: unknown; recorded_at: string }[]).map((row) => ({
            policy: decodeTimelineClockPolicy(decodeCanonicalNode(row.policy)),
            writtenAt: new Date(row.recorded_at),
          })),
          eventAt: first && new Date(first.recorded_at),
        };
      },
    );
  }

  /** Physical heads of already authorized stays, under the reporting visitor's snapshot. */
  async stayStates(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    spaces: readonly string[],
  ) {
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT ${PLACE_HEAD} ${PLACE_ROUTE}
          WHERE head.tenant_id=$1 AND head.world_id=$2 AND head.timeline_id=$3 AND head.space_id=ANY($4::text[])`,
        [scope.tenantId, scope.worldId, scope.timelineId, spaces],
      );
      return new Map(
        rows.map((value) => {
          const row = record(value, "stay");
          const stored = placeState(row);
          return [stored.spaceId, stored];
        }),
      );
    });
  }

  async hydrate(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    keepRows = false,
  ): Promise<HydratedWorldOwner> {
    const stored = await withClientTransaction(
      this.client,
      {
        authorization,
        begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      },
      async () => {
        const result = await this.client.query(
          `SELECT head.partition_id, head.space_id, stream.stream_id,
                head.routing_epoch::text AS routing_epoch,
                state.revision::text AS revision,
                state.covered_head_sequence::text AS "coveredHeadSequence",
                state.simulation_time::text AS "simulationTime",
                state.clock_owner_generation::text AS generation,
                state.document_version AS "documentVersion", state.document,
                clockgrove.read_partition_rows(state.tenant_id, state.timeline_id,
                  state.partition_id) AS rows,
                state.fork_head_sequence IS NOT NULL AS from_fork,
                state.document_hash AS "documentHash", state.state_hash AS "stateHash",
                installation.content_hash AS "packContentHash",
                installation.pack_id AS "packId", installation.pack_version AS "packVersion"
           ${ROUTE_FROM}
           JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
          WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3 AND head.space_id = $4`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
        );
        if (result.rows.length === 0) return undefined;
        if (result.rows.length !== 1) throw new JournalRouteNotFoundError(scope.spaceId);
        const stored = record(result.rows[0], "owner state");
        const partitionId = decodeOpaqueId(stored.partition_id, "PartitionId");
        const key = { tenantId: scope.tenantId, timelineId: scope.timelineId, partitionId };
        const schedules = await readPendingSchedules(this.client, key);
        const continuation = await readContinuation(this.client, key);
        // Joined only when the caller's own ceiling reads it.
        const branchOwner =
          stored.from_fork === true &&
          authorization.principalId === `system:world:${scope.worldId}`;
        const cognition = await readPartitionCognition(this.client, key, branchOwner);
        const read = {
          ...decodeLockedPartitionState(stored, schedules, continuation, cognition),
          clockPolicy: await readTimelineClockPolicy(this.client, key),
          ...routeOf(stored),
        };
        if (keepRows)
          rememberRows(scope, read, {
            ownerGeneration: BigInt(text(stored, "generation")),
            document: stored.document,
            rows: stored.rows,
            stateHash: text(stored, "stateHash"),
            documentHash: text(stored, "documentHash"),
          });
        return read;
      },
    );
    if (stored !== undefined) return stored;
    const base = await this.branches?.readBase(authorization, scope);
    return base ?? this.hydrate(authorization, await this.homeScope(authorization, scope));
  }

  /**
   * The partition's private cognition record under the caller's own ceiling: `undefined` when the
   * partition holds none or the ceiling lacks `private_cognition`.
   */
  cognition(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    partitionId: string,
  ): Promise<EncodedPartitionCognition | undefined> {
    return withClientTransaction(this.client, { authorization, begin: "BEGIN READ ONLY" }, () =>
      readPartitionCognition(this.client, {
        tenantId: scope.tenantId,
        timelineId: scope.timelineId,
        partitionId,
      }),
    );
  }

  async installedAuthoringResources(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    forkPack?: Pick<InstalledWorldResources, "packId" | "packVersion" | "contentHash">,
  ) {
    const installed = await this.installedResources(
      authorization,
      scope,
      ["archetypes", "spaces", "traits", "actors", "policies", "rules"],
      forkPack,
    );
    const metadata = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT asset_manifest_hash,migration_set_hash,
                authoring_declarations - 'openingRun' AS authoring_declarations FROM clockgrove_birth.pack_artifacts
         WHERE tenant_id=$1 AND pack_id=$2 AND pack_version=$3 AND content_hash=$4`,
          [scope.tenantId, installed.packId, installed.packVersion, installed.contentHash],
        );
        const row = record(result.rows[0], "installed authoring declarations");
        return {
          assetManifestHash: text(row, "asset_manifest_hash"),
          migrationSetHash: text(row, "migration_set_hash"),
          ...(row.authoring_declarations
            ? {
                authoringDeclarations:
                  row.authoring_declarations as import("@clockgrove/application").PackAuthoringDeclarations,
              }
            : {}),
        };
      },
    );
    return { ...installed, ...metadata };
  }

  /**
   * The installed pack's plain facts, kept with its authoring declarations at birth: what a
   * world weighs and tends by, and what looking closely tells. None for a pack born without them.
   */
  installedFacts(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    pack: Pick<InstalledWorldResources, "packId" | "packVersion" | "contentHash">,
  ): Promise<NonNullable<InstalledVisitorPolicy["facts"]>> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        // A caller-supplied hash alone never authorizes a cache hit.
        const result = await this.client.query(
          `SELECT 1 FROM clockgrove_birth.pack_artifacts
         WHERE tenant_id=$1 AND pack_id=$2 AND pack_version=$3 AND content_hash=$4`,
          [scope.tenantId, pack.packId, pack.packVersion, pack.contentHash],
        );
        if (!result.rows.length) return [];
        return structuredClone((await contentFor(this.client, scope.tenantId, pack)).facts);
      },
    );
  }

  /** The caller's visit as `read` holds it, and what was brought there; refused unless they may visit. */
  async visitorView(
    authorization: RuntimeAuthorizationContext,
    scope: Parameters<typeof visitorBrought>[2] & Pick<VisitorLooker, "watchesFrom">,
    read: Pick<HydratedWorldOwner, "document" | "coveredHeadSequence">,
  ) {
    const { principalId } = authorization;
    const brought = await visitorBrought(
      this.client,
      authorization,
      scope,
      read.coveredHeadSequence,
    );
    return { ...visitorView(read.document.state, { ...scope, principalId }, brought), brought };
  }

  /** The installed pack's resources, or only those of one kind (`policies`, say). */
  installedResources(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    kind?: string | readonly string[],
    forkPack?: Pick<InstalledWorldResources, "packId" | "packVersion" | "contentHash">,
  ): Promise<InstalledWorldResources> {
    return this.resources(authorization, scope, kind, forkPack).then(({ installed }) => installed);
  }

  /** Keep the private quote salt out of authoring and general resource reads. */
  visitorResources(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    kind: "policies" | readonly ["policies", "spaces"],
  ): Promise<InstalledWorldResources> {
    return this.visitorContent(authorization, scope, kind).then(({ installed }) => installed);
  }

  /** Visitor resources and plain facts from one authorized installation read. */
  visitorContent(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    kind: "policies" | readonly ["policies", "spaces"],
    onPack?: (held: boolean) => void,
  ) {
    return this.resources(authorization, scope, kind, undefined, true, onPack);
  }

  /** Build a target selector only from a pack whose identity this visit just checked. */
  targetContent(installation: ActInstallation, present: readonly string[]) {
    const { packId, packVersion, contentHash, shopQuoteSalt } = installation;
    const content = heldContent(contentHash);
    if (!content) return;
    const allowed = new Set(present);
    return {
      ...selectedContent(
        installation.worldId,
        { packId, packVersion, contentHash, ...(shopQuoteSalt && { shopQuoteSalt }) },
        content,
        ["policies", "spaces"],
        true,
      ),
      present: (beside: Parameters<typeof presentPersonas>[0]) =>
        presentPersonas(beside.filter((body) => allowed.has(body.placedBy))),
    };
  }

  /** The act's caller has already read this installation under row security. A different
   * isolate or eviction falls back to the ordinary authorized installation read. */
  async actContent(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    installation?: ActInstallation,
  ) {
    const kinds = ["policies", "spaces", "archetypes"];
    if (
      installation &&
      installation.tenantId === authorization.tenantId &&
      installation.tenantId === scope.tenantId &&
      installation.worldId === scope.worldId &&
      installation.principalId === authorization.principalId
    ) {
      const { packId, packVersion, contentHash, shopQuoteSalt } = installation;
      const content = heldContent(contentHash);
      if (content)
        return selectedContent(
          scope.worldId,
          { packId, packVersion, contentHash, ...(shopQuoteSalt && { shopQuoteSalt }) },
          content,
          kinds,
          true,
        );
    }
    return this.resources(authorization, scope, kinds, undefined, true);
  }

  private resources(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeAuthorizationScope,
    kind?: string | readonly string[],
    forkPack?: PackIdentity,
    visitor = false,
    onPack?: (held: boolean) => void,
  ): Promise<{ installed: InstalledWorldResources; facts: PackFacts }> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT pack_id, pack_version, content_hash${visitor ? ", shop_quote_salt" : ""}
           FROM ${forkPack ? "clockgrove_birth.pack_artifacts" : "clockgrove_birth.pack_installations"}
          WHERE tenant_id=$1 AND ${forkPack ? "(pack_id,pack_version,content_hash)=($2,$3,$4)" : "world_id=$2"}`,
          [
            scope.tenantId,
            ...(forkPack
              ? [forkPack.packId, forkPack.packVersion, forkPack.contentHash]
              : [scope.worldId]),
          ],
        );
        if (!result.rows.length) throw new JournalRouteNotFoundError(scope.worldId);
        const first = record(result.rows[0], "installed pack");
        const pack = {
          packId: text(first, "pack_id"),
          packVersion: text(first, "pack_version"),
          contentHash: text(first, "content_hash"),
        };
        onPack?.(heldContent(pack.contentHash) !== undefined);
        const content = await contentFor(this.client, scope.tenantId, pack);
        return selectedContent(
          scope.worldId,
          {
            ...pack,
            ...(visitor &&
              first.shop_quote_salt != null && { shopQuoteSalt: text(first, "shop_quote_salt") }),
          },
          content,
          kind,
          visitor,
        );
      },
    );
  }
}

/** Return detached bytes and fact values. A readonly resource still has a mutable byte array. */
function selectedContent(
  worldId: string,
  pack: Omit<InstalledWorldResources, "resources">,
  content: Awaited<ReturnType<typeof contentFor>>,
  kind: string | readonly string[] | undefined,
  withFacts: boolean,
) {
  const kinds = typeof kind === "string" ? [kind] : kind;
  const resources = kinds
    ? content.resources.filter((r) => kinds.includes(r.kind))
    : content.resources;
  if (!resources.length) throw new JournalRouteNotFoundError(worldId);
  return {
    installed: { ...pack, resources: resources.map((r) => ({ ...r, content: r.content.slice() })) },
    facts: withFacts ? structuredClone(content.facts) : [],
  };
}

const OPEN_GAMES_PATH = `$[1][*] ? (@[0] == "header")[1][1][*]
      ? (@[0] == "state")[1][1][*]
      ? (@[0] == "games")[1][1][*]
      ? (@[0] == "open")[1]`;
// Project just the earliest wall deadline or reminder from header.state.games.open[*].turn.
// Other clock reads stay on the clock row and the indexed simulation schedule.
// Only sealed turns carry waits. Reads wake these rounds without changing other games' late wakes.
const deadlineSql = (filter: string) => `CASE WHEN timeline.kind <> 'branch' THEN (
  SELECT min((deadline #>> '{}')::bigint)::text FROM jsonb_path_query(state.document,
    'strict ${OPEN_GAMES_PATH}[1][*][1][*] ? (@[0] == "turn"${filter})[1][1][*]
      ? (@[0] == "deadline" || @[0] == "remindAt")[1][1]'
  ) deadlines(deadline)
) END`;
const SEALED_DEADLINE_SQL = `${deadlineSql(' && exists (@[1][1][*] ? (@[0] == "waits"))')} AS sealed_deadline,`;
const GAME_DEADLINE_SQL = `${deadlineSql("")} AS game_deadline, ${SEALED_DEADLINE_SQL}`;

type WaitScope = Omit<RuntimeAuthorizationScope, "spaceId">;

/** Read one inspector page inside its existing authorized transaction. */
export async function reportedWaitFacts(
  client: PostgreSqlClient,
  scope: WaitScope,
  commandIds: string[],
) {
  if (!commandIds.length) return [];
  const clocks = await waitClocks(client, scope, [...new Set(commandIds)]);
  if (!clocks.size) return [];
  return waitFacts(
    client,
    scope,
    Array.from(clocks, ([commandId, clock]) => ({
      commandId,
      through: clock.simulationAnchor.toString(),
      releasedBy: clock.wait?.commandId ?? commandId,
    })),
  );
}

function waitClocksSql(requests: string, eventType: string) {
  return `SELECT asked.command_id, change.payload -> 'clockPolicy' AS clock, change.command_id AS release, change.partition_sequence
           FROM ${requests} AS request
           JOIN clockgrove.journal_events AS asked ON asked.command_id = request.id
           JOIN LATERAL (
             SELECT event.payload, event.command_id, event.partition_sequence FROM clockgrove.journal_events AS event
              WHERE event.tenant_id = asked.tenant_id AND event.timeline_id = asked.timeline_id
                AND event.partition_id = asked.partition_id AND event.event_type = asked.event_type
                AND event.partition_sequence >= asked.partition_sequence
                AND NOT jsonb_path_exists(event.payload -> 'clockPolicy',
                  'strict $[1][*] ? (@[0] == "skip")[1][1][*][1][*] ? (@[0] == "requestId" && @[1][1] == $id)',
                  jsonb_build_object('id',request.id))
              ORDER BY event.partition_sequence LIMIT 2
           ) AS change ON true
          WHERE asked.tenant_id = $1 AND asked.world_id = $2 AND asked.timeline_id = $3
            AND asked.event_type = ${eventType}
          ORDER BY change.partition_sequence`;
}

async function waitClocks(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: WaitScope,
  commandIds: string[],
) {
  const { rows } = await client.query(waitClocksSql("(SELECT unnest($4::text[]) AS id)", "$5"), [
    tenantId,
    worldId,
    timelineId,
    commandIds,
    CLOCK_POLICY_CHANGED,
  ]);
  return decodeWaitClocks(rows);
}

function decodeWaitClocks(rows: readonly unknown[]) {
  const changes = new Map<string, { policy: TimelineClockPolicy; release: string }[]>();
  for (const row of rows) {
    const change = record(row, "clock");
    const id = text(change, "command_id");
    const clocks = changes.get(id) ?? [];
    clocks.push({
      policy: decodeTimelineClockPolicy(decodeCanonicalNode(change.clock)),
      release: text(change, "release"),
    });
    changes.set(id, clocks);
  }
  const result = new Map<string, TimelineClockPolicy>();
  for (const [commandId, clocks] of changes) {
    const first = clocks[0];
    if (
      !first?.policy.wait ||
      first.policy.wait.commandId !== first.release ||
      (first.release !== commandId &&
        !first.policy.reports?.some((report) => report.requestId === commandId))
    )
      continue;
    const next = clocks[1]?.policy;
    result.set(commandId, next?.wait?.commandId === first.release ? next : first.policy);
  }
  return result;
}

function waitFactsSql(requests: string, eventType: string) {
  return `SELECT asked.command_id, e.payload -> 'fact' AS fact, asked.attribution AS player
           FROM ${requests} AS request
           JOIN clockgrove.journal_events asked ON asked.command_id = request."commandId"
           JOIN clockgrove.journal_events started
             ON started.tenant_id = asked.tenant_id AND started.timeline_id = asked.timeline_id
            AND started.partition_id = asked.partition_id AND started.command_id = request."releasedBy"
            AND started.event_type = ${eventType} AND started.partition_sequence >= asked.partition_sequence
           LEFT JOIN LATERAL (
             SELECT later.partition_sequence FROM clockgrove.journal_events later
              WHERE later.tenant_id = asked.tenant_id AND later.timeline_id = asked.timeline_id
                AND later.partition_id = asked.partition_id
                AND later.partition_sequence > started.partition_sequence
                AND later.command_id <> started.command_id
                AND (later.simulation_time > request.through OR
                     EXISTS (
                       SELECT 1 FROM clockgrove.command_receipts receipt
                        WHERE receipt.tenant_id = later.tenant_id AND receipt.command_id = later.command_id
                          AND receipt.attribution ? 'worldMembershipId' AND receipt.attribution ? 'personaId'
                     ))
              ORDER BY later.partition_sequence LIMIT 1
           ) AS boundary ON true
           JOIN clockgrove.journal_events e
             ON e.tenant_id = asked.tenant_id AND e.timeline_id = asked.timeline_id
            AND e.partition_id = asked.partition_id AND e.partition_sequence > started.partition_sequence
          WHERE asked.tenant_id = $1 AND asked.world_id = $2 AND asked.timeline_id = $3
            AND asked.event_type = ${eventType}
            AND e.command_id <> asked.command_id AND e.simulation_time <= request.through
            AND e.event_type = 'visitor.commons' AND ((e.payload #>> '{fact,action}' = 'game-points'
            AND e.payload #>> '{fact,principalId}' = asked.attribution ->> 'principalId'
            AND e.payload #>> '{fact,worldMembershipId}' = asked.attribution ->> 'worldMembershipId'
            AND e.payload #>> '{fact,personaId}' = asked.attribution ->> 'personaId')
            OR (e.payload #>> '{fact,action}' = 'game-ended'
                AND e.payload #> '{fact,players}' @> jsonb_build_array(jsonb_build_object(
                  'principalId', asked.attribution ->> 'principalId',
                  'worldMembershipId', asked.attribution ->> 'worldMembershipId',
                  'personaId', asked.attribution ->> 'personaId'))))
            AND (boundary.partition_sequence IS NULL OR e.partition_sequence < boundary.partition_sequence)
          ORDER BY e.partition_sequence`;
}

async function waitFacts(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: WaitScope,
  waits: { commandId: string; through: string; releasedBy: string }[],
) {
  // The next player command may start at the same instant the wait ended.
  // A clock command can emit events attributed to a player acting on standing orders.
  const facts = await client.query(
    waitFactsSql(
      '(SELECT * FROM jsonb_to_recordset($4::jsonb) AS input("commandId" text, through bigint, "releasedBy" text))',
      "$5",
    ),
    [tenantId, worldId, timelineId, JSON.stringify(waits), CLOCK_POLICY_CHANGED],
  );
  return decodeWaitFacts(facts.rows);
}

function decodeWaitFacts(rows: readonly unknown[]) {
  return rows.map((row) => {
    const event = record(row, "game fact");
    const { fact, player } = event;
    const by = record(player, "waiter");
    return {
      commandId: text(event, "command_id"),
      fact,
      player: {
        principalId: text(by, "principalId"),
        worldMembershipId: text(by, "worldMembershipId"),
        personaId: text(by, "personaId"),
      },
    };
  });
}

// Resolve only the caller's report. Skip votes precede the release, and a second
// change for the same wait can shorten it. Keep the journal boundaries shared
// with the standalone wait and inspector reads.
const lookWaitSql = `(
  WITH report AS (
    SELECT jsonb_path_query_first(item, 'strict $[1][*] ? (@[0] == "requestId")[1][1]') #>> '{}' AS id
    FROM jsonb_array_elements(jsonb_path_query_first(policy.journal_clock_event->'clockPolicy',
      'strict $[1][*] ? (@[0] == "reports")[1][1]')) item
    WHERE jsonb_path_query_first(item, 'strict $[1][*] ? (@[0] == "player")[1][1]') #>> '{}' = $8
  ), changes AS MATERIALIZED (
    ${waitClocksSql("report", "$9")}
  ), released AS (
    SELECT command_id, release FROM changes ORDER BY partition_sequence LIMIT 1
  ), completed AS (
    SELECT changes.command_id AS "commandId", released.release AS "releasedBy",
      (jsonb_path_query_first(clock, 'strict $[1][*] ? (@[0] == "simulationAnchor")[1][1]') #>> '{}')::bigint AS through
    FROM changes JOIN released USING(command_id)
    WHERE jsonb_path_query_first(clock, 'strict $[1][*] ? (@[0] == "wait")[1][1][*] ? (@[0] == "commandId")[1][1]') #>> '{}' = released.release
    ORDER BY changes.partition_sequence DESC LIMIT 1
  )
  SELECT jsonb_build_object(
    'changes', (SELECT jsonb_agg(changes ORDER BY partition_sequence) FROM changes),
    'facts', ARRAY(SELECT to_jsonb(award) FROM (${waitFactsSql("completed", "$9")}) award)
  ) FROM released
)`;

function decodeLookWait(value: unknown, policy: TimelineClockPolicy, player: string) {
  if (value === null) return;
  const commandId = policy.reports?.find((report) => report.player === player)?.requestId;
  if (!commandId) return;
  const { changes, facts } = record(value, "play wait");
  if (!Array.isArray(changes) || !Array.isArray(facts)) throw new TypeError("Invalid play wait");
  const clock = decodeWaitClocks(changes).get(commandId);
  return clock ? { commandId, clock, facts: decodeWaitFacts(facts) } : undefined;
}

export function decodeUploads(value: unknown) {
  if (!Array.isArray(value)) throw new TypeError("Missing uploads");
  return value.map((upload) => {
    const row = record(upload, "passed media");
    const kind = row.kind;
    if (kind !== "photo" && kind !== "sound") throw new TypeError("Invalid media kind");
    return { item: text(row, "item"), kind } as const;
  });
}
