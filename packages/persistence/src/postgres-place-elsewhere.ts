import {
  crossingPlayer,
  decodeCanonicalNode,
  type ElsewhereInWorld,
  isPlaced,
  type LockedPartitionState,
  type VisitorBody,
  type WorldPartitionScope,
} from "@clockgrove/application";
import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";

/** Selection only. The owner checks the actual thing under its lock before sending it. */
export async function readRecallElsewhere(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId, partitionId }: WorldPartitionScope,
) {
  const { rows } = await client.query(
    `WITH RECURSIVE candidates AS (
       SELECT tenant_id, timeline_id, partition_id, collection, row_key, value
         FROM clockgrove.partition_state_rows
         JOIN clockgrove.timeline_partitions USING (tenant_id, timeline_id, partition_id)
        WHERE (tenant_id, world_id, timeline_id) = ($1, $2, $3) AND partition_id <> $4
          AND (collection = 'visitor' OR (collection = 'thing' AND
            jsonb_path_exists(value, 'strict $[1][*] ? (@[0] == "carriage")')))
       UNION
       SELECT tenant_id, timeline_id, partition_id, parent.collection, parent.row_key, parent.value
         FROM candidates AS child
         JOIN clockgrove.partition_state_rows AS parent USING (tenant_id, timeline_id, partition_id)
        WHERE child.collection = 'thing' AND parent.collection = 'thing'
          AND parent.row_key = jsonb_path_query_first(child.value,
            'strict $[1][*] ? (@[0] == "containment")[1][1][*] ? (@[0] == "containerId")[1]')->>1)
     SELECT collection, value FROM candidates ORDER BY partition_id COLLATE "C", row_key COLLATE "C"`,
    [tenantId, worldId, timelineId, partitionId],
  );
  type Other = NonNullable<LockedPartitionState["recallElsewhere"]>;
  const entities: Other["entities"][number][] = [];
  const visitors: VisitorBody[] = [];
  for (const value of rows) {
    const row = record(value, "recall candidate");
    if (row.collection === "visitor") visitors.push(decodeCanonicalNode(row.value) as VisitorBody);
    else entities.push(decodeCanonicalNode(row.value) as Other["entities"][number]);
  }
  return { entities, visitors };
}

type Timeline = Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">;

/**
 * The rooms of a world a person may play in, for that person's own act or a step of the world. Their
 * memberships are locked until the transaction ends, so none is lost before what rests on it commits.
 */
export async function readMemberships(
  client: PostgreSqlClient,
  timeline: Timeline,
  person: string,
): Promise<ElsewhereInWorld["memberships"]> {
  return (await readPartyMemberships(client, timeline, [person])).get(person) ?? [];
}

export async function readPartyMemberships(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: Timeline,
  people: readonly string[],
) {
  const { rows } = await client.query(
    `SELECT person, space_id, membership_id, persona_id FROM unnest($4::text[]) AS person
    CROSS JOIN LATERAL clockgrove.player_memberships($1,$2,$3,person)
    ORDER BY person COLLATE "C", space_id COLLATE "C"`,
    [tenantId, worldId, timelineId, [...new Set(people)].sort()],
  );
  return decodeParty(rows);
}

export function decodeParty(rows: readonly unknown[]) {
  const result = new Map<string, ElsewhereInWorld["memberships"][number][]>();
  for (const value of rows) {
    const row = record(value, "membership");
    const person = text(row, "person");
    const entries = result.get(person) ?? [];
    entries.push({
      spaceId: decodeOpaqueId(text(row, "space_id"), "SpaceId"),
      worldMembershipId: decodeOpaqueId(text(row, "membership_id"), "WorldMembershipId"),
      personaId: decodeOpaqueId(text(row, "persona_id"), "WorldPersonaId"),
    });
    result.set(person, entries);
  }
  return result;
}

/**
 * Whether the player a `place.arrive` brings may still act here, by the very membership and persona
 * they come as, of the very room they come by; `undefined` when it brings none.
 */
export async function readArrivalAdmitted(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: Timeline,
  arrival: unknown,
): Promise<Pick<LockedPartitionState, "admitsPlayer" | "carriedHands">> {
  const { departureEventId } = record(arrival, "arrival");
  const { rows } = await client.query(
    `SELECT e.event_type, e.payload,
        (SELECT field->1 FROM jsonb_array_elements(s.document->1) header,
          jsonb_array_elements(header->1->1) state, jsonb_array_elements(state->1->1) field
          WHERE header->>0='header' AND state->>0='state' AND field->>0='privateHoldings') AS held
      FROM clockgrove.events e JOIN clockgrove.partition_states s USING (tenant_id,timeline_id,partition_id)
      WHERE (e.tenant_id, e.world_id, e.timeline_id, e.event_id) = ($1, $2, $3, $4)`,
    [tenantId, worldId, timelineId, departureEventId],
  );
  const departure = record(rows[0], "departure");
  const player = crossingPlayer({
    type: text(departure, "event_type"),
    payload: departure.payload,
  });
  if (player === undefined) return {};
  const party = [player, ...(player.companions ?? [])];
  const theirs = await readPartyMemberships(
    client,
    { tenantId, worldId, timelineId },
    party.map((one) => one.as.principalId),
  );
  const admitsPlayer = party.every(({ as, memberSpaceId }) =>
    theirs
      .get(as.principalId)
      ?.some(
        (one) =>
          one.spaceId === memberSpaceId &&
          one.worldMembershipId === as.worldMembershipId &&
          one.personaId === as.personaId,
      ),
  );
  if (!admitsPlayer || !departure.held) return { admitsPlayer };
  type Held = LockedPartitionState["document"]["state"]["privateHoldings"];
  const held = decodeCanonicalNode(departure.held) as NonNullable<Held>;
  const carriedHands = held.flatMap(({ holding, gameId, hands }) =>
    hands.flatMap((hand) => {
      if (!hand.away || hand.away.departure !== departureEventId || hand.away.crossing !== "carry")
        return [];
      const member = party.find((one) => one.as.principalId === hand.principalId);
      if (!member) throw new TypeError("a carried hand belongs to a traveller");
      return [{ holding, ...(gameId && { gameId }), by: member.as, pieces: hand.pieces }];
    }),
  );
  return { admitsPlayer, carriedHands };
}

/** Only a committed arrival frees the origin's reservation. Refusals restore it in place. */
export async function arrivedHands(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: Timeline,
  held: LockedPartitionState["document"]["state"]["privateHoldings"],
) {
  const pending = held?.flatMap((deck) =>
    deck.hands.flatMap(({ away, principalId }) =>
      away
        ? [{ departure: away.departure, keeper: away.crossing === "keep" ? principalId : null }]
        : [],
    ),
  );
  if (!pending?.length) return {};
  const { rows } = await client.query(
    `SELECT DISTINCT arrival.causation_id, pending.keeper,
            pending.keeper IS NOT NULL AND EXISTS (
              SELECT 1 FROM clockgrove.events AS departure
               WHERE (departure.tenant_id, departure.world_id, departure.timeline_id) = ($1,$2,$3)
                 AND departure.principal_id = pending.keeper
                 AND departure.journal_position > arrival.journal_position
                 AND departure.event_type = 'VisitorTransition' AND departure.payload->>'kind' = 'left'
            ) AS departed
       FROM unnest($4::text[], $5::text[]) AS pending(id, keeper)
       JOIN clockgrove.events AS arrival ON arrival.causation_id = pending.id
      WHERE (arrival.tenant_id, arrival.world_id, arrival.timeline_id) = ($1,$2,$3)
        AND arrival.event_type = 'place.arrived'`,
    [
      tenantId,
      worldId,
      timelineId,
      pending.map((one) => one.departure),
      pending.map((one) => one.keeper),
    ],
  );
  const arrivedHands = new Set<string>();
  const departedHolders = new Set<string>();
  for (const value of rows) {
    const row = record(value, "arrival");
    arrivedHands.add(text(row, "causation_id"));
    if (row.departed === true) departedHolders.add(text(row, "keeper"));
  }
  return { arrivedHands, departedHolders };
}

/**
 * The memberships that may name the player whose body stands in the place of `at`: of the place's own
 * room, then of the world's entry when it is a room of that place and they act by it. IDs alone say
 * nothing, since a membership of another place may have the same.
 */
export async function readMembershipsAt(
  client: PostgreSqlClient,
  timeline: Timeline,
  at: SpaceId,
  body: VisitorBody,
  entrySpaceId: string | undefined,
): Promise<ElsewhereInWorld["memberships"]> {
  const theirs = await readMemberships(client, timeline, body.principalId);
  const own = theirs.filter(({ spaceId }) => spaceId === at);
  const entry = theirs.find(
    (one) =>
      one.spaceId === entrySpaceId &&
      one.spaceId !== at &&
      one.worldMembershipId === body.worldMembershipId &&
      one.personaId === body.personaId,
  );
  if (entry === undefined) return own;
  const { rows } = await client.query("SELECT clockgrove.home_of_space($1, $2, $3) AS home", [
    timeline.tenantId,
    timeline.worldId,
    entry.spaceId,
  ]);
  return record(rows[0], "entry home").home === at ? [...own, entry] : own;
}

/**
 * Whether two different players have ever been in a world of many places. Everyone enters by the first,
 * which keeps a row for each of them wherever they went since, so it alone is asked.
 */
export async function readSharedWorld(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: Timeline,
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT count(DISTINCT field#>>'{1,1}') > 1 AS shared
       FROM clockgrove.partition_state_rows AS body
      CROSS JOIN LATERAL jsonb_array_elements(body.value->1) AS field
      WHERE body.tenant_id = $1 AND body.timeline_id = $3 AND body.collection = 'visitor'
        AND field->>0 = 'principalId' AND body.partition_id = (
          SELECT partition_id FROM clockgrove.partition_states
           WHERE (tenant_id, world_id, timeline_id) = ($1, $2, $3)
           ORDER BY space_id COLLATE "C" LIMIT 1)`,
    [tenantId, worldId, timelineId],
  );
  return record(rows[0], "shared world").shared === true;
}

/** Where a person is in a world of many places, and its other players, whom `partitionId` cannot see. */
export interface PlayersElsewhere extends Omit<ElsewhereInWorld, "memberships"> {
  /** The room that names the other place they are in; absent while they are on the way. */
  readonly at?: SpaceId;
}

/**
 * Each player's last coming or going anywhere in the world says where they are: a departure nothing has
 * answered is on the way. Read as the world's owner. Players join by the first place alone, so while its
 * row is locked nobody comes into the world anywhere, and one read of the others is enough.
 */
export async function readPlayersElsewhere(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId, partitionId }: WorldPartitionScope,
  person: string,
): Promise<PlayersElsewhere> {
  const { rows } = await client.query(playersElsewhereSql("$4"), [
    tenantId,
    worldId,
    timelineId,
    partitionId,
  ]);
  return decodePlayersElsewhere(rows, person);
}

export const playersElsewhereSql = (partition: string) => `WITH placed AS (
       SELECT DISTINCT ON (event.principal_id) event.principal_id, body.partition_id, event.event_id,
              home.space_id, body.value, event.payload->>'crossing' = 'departs' AS leaving,
              -- An undo that took the departure back does not begin the stay again.
              EXISTS (SELECT FROM clockgrove.journal_events AS ended
                WHERE (ended.tenant_id, ended.timeline_id, ended.principal_id) = ($1, $3, event.principal_id)
                  AND ended.event_type IN ('VisitorTransition', 'visitor.ended') AND ended.payload ? 'forGood'
                  AND ended.journal_position >= event.journal_position) AS ended
         FROM clockgrove.partition_state_rows AS body
         JOIN clockgrove.timeline_partitions AS home USING (tenant_id, timeline_id, partition_id)
        -- Extract the text before the lookup. Under RLS a JSON expression on the
        -- right of event_id would filter the journal instead of probing its key.
        CROSS JOIN LATERAL (
          SELECT field#>>'{1,1}' AS id FROM jsonb_array_elements(body.value->1) AS field
           WHERE field->>0 = 'placedBy' OFFSET 0
        ) placement
        CROSS JOIN LATERAL (
          SELECT principal_id, event_id, payload, journal_position FROM clockgrove.events
           WHERE tenant_id = $1 AND event_id = placement.id LIMIT 1
        ) event
        WHERE body.tenant_id = $1 AND home.world_id = $2 AND body.timeline_id = $3
          AND body.collection = 'visitor'
        ORDER BY event.principal_id, event.journal_position DESC)
     SELECT principal_id, space_id, value, ended, coalesce(leaving, false) AS leaving,
            clockgrove.visitor_authorized($1,$2,$3,partition_id,space_id,NULL,NULL,NULL,event_id) AS admitted
       FROM placed WHERE partition_id <> ${partition} OR leaving`;

export function decodePlayersElsewhere(rows: readonly unknown[], person: string): PlayersElsewhere {
  let players = 0;
  let theirs: Omit<PlayersElsewhere, "players"> = { present: false };
  for (const value of rows) {
    const row = record(value, "player elsewhere");
    const body = decodeCanonicalNode(row.value) as VisitorBody;
    const leaving = row.leaving === true;
    const present =
      row.ended !== true && (leaving || isPlaced(body) || body.steppedOut !== undefined);
    if (row.principal_id !== person) {
      if (present && !body.needs?.diedBy && row.admitted === true) players += 1;
      continue;
    }
    theirs = {
      present,
      last: row.ended === true ? endedBody(body) : body,
      ...(present && !leaving && { at: decodeOpaqueId(text(row, "space_id"), "SpaceId") }),
    };
  }
  return { ...theirs, players };
}

/** A new stay takes only the name from the one that ended. */
const endedBody = ({
  principalId,
  worldMembershipId,
  personaId,
  playerName,
  placedBy,
  turn,
}: VisitorBody): VisitorBody => ({
  principalId,
  worldMembershipId,
  personaId,
  ...(playerName && { playerName }),
  spaceId: null,
  placedBy,
  turn,
  discoveries: [],
  crossings: [],
});

/** Whoever is to be removed is in another place of the world, whose owner alone can take them out. */
export class PlayerElsewhereError extends Error {
  override readonly name = "PlayerElsewhereError";

  constructor(
    /** The room that names the other place. */
    readonly at: SpaceId,
    /** Whom to remove, whichever persona a room there knows them by. */
    readonly principalId: VisitorBody["principalId"],
    /** The rooms there whose membership may name them: the place's own, then the entry, if they act by it. */
    readonly rooms: ElsewhereInWorld["memberships"],
  ) {
    super("the player is in another place");
  }
}
