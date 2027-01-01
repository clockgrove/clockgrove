import {
  type CanonicalNode,
  ConversationRefusedError,
  cargoAfterUndo,
  clockRunsOnItsOwn,
  decodeCanonicalNode,
  type RuntimeAuthorizationContext,
  type TakenBack,
  type TimelineClockPolicy,
  type undoActionOf,
  type WorldPartitionScope,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type {
  EngineKept,
  GamesState,
  PlaceCargo,
  StancesState,
  WorldEntity,
} from "@clockgrove/domain";
import {
  DUE_ORDER,
  decodeContinuationRow,
  decodePendingScheduleRow,
  SCHEDULE_COLUMNS,
} from "./postgres-schedules.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { CLOCK_POLICY_COLUMNS, clockPolicyOf, record, text } from "./postgres-world-command.js";
import { KEPT_ON_WAY } from "./undo-crossing.js";

type Undone = Extract<TakenBack, { readonly acts: number }>;

interface Answer {
  readonly saved?: true;
  readonly refused?: string;
  readonly waiting?: readonly string[];
  readonly undoId?: string;
  readonly aggregate?: unknown;
  readonly acts?: number;
  readonly players?: readonly string[];
  readonly facts?: readonly unknown[];
  readonly elsewhere?: Readonly<Record<string, readonly unknown[]>>;
  readonly engine?: EngineKept;
  readonly wallTime?: string;
}

/**
 * Asks the journal to take back what a visitor's undo names, in the command's transaction with its
 * place locked. A world it did take back answers with the partition's state as it now is, which the
 * command goes on from in place of the one it locked.
 */
export async function takeBack(
  client: PostgreSqlClient,
  scope: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId" | "partitionId">,
  action: NonNullable<ReturnType<typeof undoActionOf>>,
  { closures = [], ...before }: Pick<Undone, "revision" | "clock" | "places" | "closures">,
  memberRoom?: string,
): Promise<{ readonly takenBack: TakenBack; readonly aggregate?: unknown }> {
  const { rows } = await client.query("SELECT clockgrove.take_back($1::jsonb, $2) AS answer", [
    JSON.stringify({ ...action, memberRoom }),
    clockRunsOnItsOwn(before.clock),
  ]);
  const { answer } = rows[0] as { readonly answer: Answer };
  const { refused, waiting, undoId, aggregate, acts, players, facts, engine, wallTime } = answer;
  if (answer.saved) return { takenBack: { saved: true } };
  if (refused !== undefined)
    return {
      takenBack: { refused, ...(waiting && { waiting }), ...(undoId !== undefined && { undoId }) },
    };
  if (acts === undefined || !players || !facts || !engine || wallTime === undefined || !aggregate)
    throw new TypeError("PostgreSQL returned a malformed undo");
  // The world's clock is one, so it goes on from where the place that had got furthest stood.
  let reached = BigInt(text(record(aggregate, "partition state"), "simulationTime"));
  let line: bigint | undefined;
  let places = before.places;
  let restored: ReturnType<typeof decodeSubjects> = [];
  if (places.length > 0) {
    // Only a place whose games changed can have points to carry into the reply.
    const changed = Object.entries(answer.elsewhere ?? {})
      .filter(([, values]) => values.length)
      .map(([id]) => id);
    const furthest = await client.query(
      `SELECT ${subjectsClosedElsewhere} AS subjects,
              max(simulation_time)::text AS reached,
              coalesce(jsonb_object_agg(partition_id, jsonb_path_query_first(document,
                'strict $[1][*] ? (@[0] == "header")[1][1][*] ? (@[0] == "state")[1][1][*] ? (@[0] == "games")[1]')) FILTER (WHERE partition_id = ANY($5::text[])), '{}') AS games,
              (SELECT line::text FROM clockgrove.undo_lines WHERE tenant_id = $1 AND timeline_id = $2) AS line
         FROM clockgrove.partition_states WHERE tenant_id = $1 AND timeline_id = $2`,
      [scope.tenantId, scope.timelineId, scope.partitionId, scope.worldId, changed],
    );
    const row = record(furthest.rows[0], "time reached");
    restored = decodeSubjects(row.subjects);
    const games = record(row.games, "restored games");
    places = places.map((left) => {
      const id = left.route.partitionId;
      const node = games[id];
      return {
        ...left,
        facts: answer.elsewhere?.[id] ?? [],
        ...(node != null && {
          restoredGames: decodeCanonicalNode(node as CanonicalNode) as GamesState,
        }),
      };
    });
    reached = BigInt(text(row, "reached"));
    line = BigInt(text(row, "line"));
  }
  // Delivery reads only the latest undo. Carry forward the restored departure's earlier
  // closures even if the discarded arrival reopened them. A newer closing takes precedence.

  const there = new Set(restored.flatMap(({ original }) => original.map(({ id }) => id)));
  const key = ({ actorId, subjectId }: StancesState["closed"][number]) =>
    JSON.stringify([actorId, subjectId]);
  const current = new Set(closures.map(key));
  const carried = restored.flatMap(({ effective }) =>
    effective.filter((one) => !there.has(one.id) && !current.has(key(one))),
  );
  const { rows: ended } = await client.query(
    `SELECT DISTINCT gone.principal_id AS "principalId", gone.attribution->>'personaId' AS "personaId"
       FROM clockgrove.journal_events AS gone
      WHERE (gone.tenant_id, gone.timeline_id) = ($1, $2)
        AND gone.event_type IN ('VisitorTransition', 'visitor.ended') AND gone.payload ? 'forGood'
        AND NOT gone.payload ? 'elsewhere'
        AND NOT EXISTS (SELECT FROM clockgrove.events AS kept
             WHERE (kept.tenant_id, kept.event_id) = (gone.tenant_id, gone.event_id))
        AND NOT EXISTS (SELECT FROM clockgrove.events AS back
             WHERE (back.tenant_id, back.timeline_id, back.principal_id) = ($1, $2, gone.principal_id)
               AND back.event_type = 'VisitorTransition' AND back.payload->>'kind' = 'joined'
               AND back.journal_position > gone.journal_position)`,
    [scope.tenantId, scope.timelineId],
  );
  const lost = [...closures.filter(({ id }) => !there.has(id)), ...carried];
  const taken = {
    acts,
    players,
    places,
    facts,
    engine,
    wallTime: BigInt(wallTime),
    closures: lost,
    ...(ended.length && {
      ended: (ended as { principalId: string; personaId: string }[]).map((one) => ({
        principalId: decodeOpaqueId(one.principalId, "PrincipalId"),
        personaId: decodeOpaqueId(one.personaId, "WorldPersonaId"),
      })),
    }),
  };
  return {
    takenBack: { ...before, ...taken, reached, ...(line !== undefined && { line }) },
    aggregate,
  };
}

// Read travelling cargo and settled rows in one snapshot, including a refused trip on its way back.
const unansweredCargo = `FROM clockgrove.event_dispatches AS message
       JOIN clockgrove.events AS told USING (tenant_id, event_id)
       JOIN clockgrove.events AS sent ON (sent.tenant_id, sent.command_id) = (told.tenant_id, told.command_id)
        AND sent.event_type IN ('place.departed', 'place.refused')
       JOIN clockgrove.events AS event ON event.tenant_id = sent.tenant_id
        AND event.event_id = CASE sent.event_type WHEN 'place.refused' THEN sent.causation_id ELSE sent.event_id END
      WHERE (message.tenant_id, message.world_id, message.timeline_id) = ($1, $4, $2)
        AND message.channel = 'world-reactions' AND message.consumed_at IS NULL
        AND NOT EXISTS (SELECT FROM clockgrove.events AS answer
             WHERE (answer.tenant_id, answer.causation_id) = (sent.tenant_id, sent.event_id)
               AND answer.event_type IN ('place.arrived', 'place.refused', 'place.returned'))`;

export async function restoreElsewhere(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId, partitionId }: WorldPartitionScope,
  originals: readonly string[],
): Promise<readonly WorldEntity[]> {
  const { rows } = await client.query(
    `SELECT value AS node FROM clockgrove.partition_state_rows
      WHERE (tenant_id, timeline_id) = ($1, $2) AND partition_id <> $3 AND collection = 'thing'
        AND (row_key = ANY($5::text[]) OR jsonb_path_exists(value, 'strict $[1][*] ? (@[0] == "damage")'))
     UNION ALL
     SELECT jsonb_path_query(event.payload -> 'kernelEvent',
         'strict $[1][*] ? (@[0] == "payload")[1][1][*] ? (@[0] == "cargo")[1][1][*] ? (@[0] == "entities")[1][1][*]')
       ${unansweredCargo}`,
    [tenantId, timelineId, partitionId, worldId, originals],
  );
  return rows.map((row) => decodeCanonicalNode(record(row, "thing elsewhere").node) as WorldEntity);
}

/**
 * The subjects closed to players by characters who are in another place or on the way to or from one. A message
 * is consumed only once it is answered, so who is on the way is found without reading old crossings.
 */
const subjectsClosedElsewhere = `ARRAY(SELECT row_to_json(subject) FROM (
     SELECT jsonb_path_query(state.document,
         'strict $[1][*] ? (@[0] == "header")[1][1][*] ? (@[0] == "state")[1][1][*] ? (@[0] == "stances")[1]') AS node, false AS travelling, NULL::jsonb AS undo
       FROM clockgrove.partition_states AS state
      WHERE (state.tenant_id, state.timeline_id) = ($1, $2) AND state.partition_id <> $3
     UNION ALL
     SELECT jsonb_path_query(event.payload -> 'kernelEvent',
         'strict $[1][*] ? (@[0] == "payload")[1][1][*] ? (@[0] == "cargo")[1]'), true, ${KEPT_ON_WAY}
       ${unansweredCargo}) subject)`;

function decodeSubjects(rows: unknown) {
  return (rows as { node: CanonicalNode; travelling: boolean; undo: unknown }[]).map(
    ({ node, travelling, undo }) => {
      const value = decodeCanonicalNode(node);
      if (!travelling) {
        const original = (value as StancesState).closed;
        return { original, effective: original };
      }
      const cargo = value as PlaceCargo;
      return {
        original: cargo.stances?.closed ?? [],
        effective: cargoAfterUndo(cargo, undo).stances?.closed ?? [],
      };
    },
  );
}

const queue = `state.continuation, state.continuation_hash, state.continuation_command_id,
 (SELECT coalesce(jsonb_agg(pending),'[]') FROM (
   SELECT ${SCHEDULE_COLUMNS} FROM clockgrove.partition_schedules schedule
    WHERE tenant_id=state.tenant_id AND timeline_id=state.timeline_id
      AND partition_id=state.partition_id AND status='pending' ORDER BY ${DUE_ORDER}
 ) pending) AS schedules`;

function stateInputs(row: Readonly<Record<string, unknown>>) {
  return {
    clock: clockPolicyOf(row),
    schedules: (row.schedules as unknown[]).map(decodePendingScheduleRow),
    continuation: decodeContinuationRow(row),
  };
}

/** Before take_back only the caller needs its queue. Keep each other place's old clock and revision. */
export async function beforeUndo(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId, partitionId }: WorldPartitionScope,
) {
  const { rows } = await client.query(
    `SELECT ${CLOCK_POLICY_COLUMNS}, ${queue}, ${subjectsClosedElsewhere} AS subjects,
            ARRAY(SELECT row_to_json(place) FROM (
              SELECT state.partition_id, state.space_id, stream.stream_id, state.revision::text AS revision,
                     state.clock_policy, state.fork_clock_policy, birth.clock_policy AS genesis_clock_policy,
                     state.simulation_time::text AS simulation_time
                FROM clockgrove.partition_states AS state
                JOIN clockgrove.streams AS stream USING (tenant_id, world_id, timeline_id, partition_id, space_id)
                LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
               WHERE (state.tenant_id, state.world_id, state.timeline_id) = ($1, $4, $2) AND state.partition_id <> $3
               ORDER BY state.partition_id
            ) place) AS places
       FROM clockgrove.partition_states state
       LEFT JOIN clockgrove_birth.world_birth_states birth USING (tenant_id, world_id, timeline_id)
      WHERE (state.tenant_id, state.timeline_id, state.partition_id) = ($1, $2, $3)`,
    [tenantId, timelineId, partitionId, worldId],
  );
  const here = record(rows[0], "place before undo");
  const places = (here.places as unknown[]).map((value) => {
    const row = record(value, "place");
    return {
      route: {
        partitionId: decodeOpaqueId(text(row, "partition_id"), "PartitionId"),
        spaceId: decodeOpaqueId(text(row, "space_id"), "SpaceId"),
        streamId: decodeOpaqueId(text(row, "stream_id"), "StreamId"),
      },
      revision: BigInt(text(row, "revision")),
      clock: clockPolicyOf(row),
    };
  });
  return {
    ...stateInputs(here),
    places,
    closed: decodeSubjects(here.subjects).flatMap(({ effective }) => effective),
  };
}

/** The exclusive undo lock still covers all restored places. take_back already returned the caller's document. */
export async function restoredPlaces(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId, partitionId }: WorldPartitionScope,
) {
  const { rows } = await client.query(
    `SELECT state.partition_id, ${CLOCK_POLICY_COLUMNS}, ${queue},
            CASE WHEN state.partition_id <> $4 THEN jsonb_build_object(
              'revision', state.revision::text, 'coveredHeadSequence', state.covered_head_sequence::text,
              'simulationTime', state.simulation_time::text, 'documentVersion', state.document_version,
              'document', state.document,
              'rows', clockgrove.read_partition_rows(state.tenant_id, state.timeline_id, state.partition_id),
              'documentHash', state.document_hash, 'stateHash', state.state_hash) END AS aggregate
       FROM clockgrove.partition_states state
       LEFT JOIN clockgrove_birth.world_birth_states birth USING (tenant_id, world_id, timeline_id)
      WHERE (state.tenant_id, state.world_id, state.timeline_id) = ($1, $2, $3)`,
    [tenantId, worldId, timelineId, partitionId],
  );
  return new Map(
    rows.map((value) => {
      const row = record(value, "restored place");
      return [
        text(row, "partition_id"),
        { ...stateInputs(row), aggregate: row.aggregate },
      ] as const;
    }),
  );
}

/** Whether the words a guest's Talk began with were taken back, by the id of the Talk or of a part of it. */
export async function talkTakenBack(
  client: PostgreSqlClient,
  tenantId: string,
  part: string,
): Promise<boolean> {
  const { rows } = await client.query("SELECT clockgrove.talk_taken_back($1, $2) AS gone", [
    tenantId,
    part,
  ]);
  return (rows[0] as { readonly gone: boolean }).gone;
}

/** A conversation, by the timeline it is on. */
interface ConversationKey {
  readonly tenantId: string;
  readonly timelineId: string;
  readonly sessionId: string;
}

/** Whether an undo closed this conversation of the caller's, archived by its participant before or not. */
export async function conversationTakenBack(
  client: PostgreSqlClient,
  { tenantId, timelineId, sessionId }: ConversationKey,
): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT clockgrove.conversation_taken_back($1, $2, $3) AS gone",
    [tenantId, timelineId, sessionId],
  );
  return (rows[0] as { readonly gone: boolean }).gone;
}

/** Holds off any undo until the caller's transaction ends. Ask before it locks a row, as an undo does. */
export async function holdLine(
  client: PostgreSqlClient,
  key: Pick<ConversationKey, "tenantId" | "timelineId">,
): Promise<void> {
  await client.query("SELECT clockgrove.hold_line($1, $2)", [key.tenantId, key.timelineId]);
}

/**
 * Refuses what a conversation that an undo closed still asks for, and holds off any undo until the caller's
 * transaction ends. Ask in the transaction that writes, before it locks a row: an undo takes this lock first.
 */
export async function holdConversationInPlay(
  client: PostgreSqlClient,
  key: ConversationKey,
): Promise<void> {
  await holdLine(client, key);
  if (await conversationTakenBack(client, key))
    throw new ConversationRefusedError("conversation_not_active");
}

/**
 * What ids derived from a timeline's history name it by. A firing or a job that happens again after an
 * undo is another one: the first keeps its receipts.
 */
export async function readLine(
  client: PostgreSqlClient,
  scope: { readonly tenantId: string; readonly timelineId: string },
): Promise<string> {
  const { rows } = await client.query(
    "SELECT line::text AS line FROM clockgrove.undo_lines WHERE tenant_id = $1 AND timeline_id = $2 AND line > 0",
    [scope.tenantId, scope.timelineId],
  );
  return lineName(scope.timelineId, (rows[0] as { readonly line: string } | undefined)?.line);
}

/** `readLine`'s name for a line by its number, which a town and a world never taken back lack or have as 0. */
export function lineName(timelineId: string, line: string | null | undefined): string {
  return line === undefined || line === null || line === "0"
    ? timelineId
    : `${timelineId}/line/${line}`;
}

/** Whether the caller has an act to take back in this world now (`docs/protocols/undo.md`). */
export async function mayUndo(
  client: PostgreSqlClient,
  scope: { readonly worldId: string; readonly timelineId: string },
  clock: TimelineClockPolicy,
): Promise<boolean> {
  const { rows } = await client.query("SELECT clockgrove.may_undo($1, $2, $3) AS may", [
    scope.worldId,
    scope.timelineId,
    clockRunsOnItsOwn(clock),
  ]);
  return (rows[0] as { readonly may: boolean }).may;
}

/**
 * The undo someone asks this world's players to agree to, if there is one, as the caller may see it:
 * without who asks when the act was given in secret; and the restart that waits for the caller's yes.
 */
export async function readQuestions(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly worldId: string; readonly timelineId: string; readonly spaceId?: string },
): Promise<{
  readonly undo?: {
    readonly undoId: string;
    readonly askedBy?: string;
    readonly saved?: true;
    readonly needsYou: boolean;
  };
  readonly restart?: { readonly askedBy?: string };
}> {
  const at = [scope.worldId, scope.timelineId, scope.spaceId];
  const [undos, restarts] = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    async () => [
      (await client.query("SELECT * FROM clockgrove.asked_undo($1, $2, $3)", at)).rows,
      (await client.query("SELECT asked_by FROM clockgrove.asked_restart($1, $2, $3)", at)).rows,
    ],
  );
  return decodeQuestions(undos?.[0], restarts?.[0]);
}

export function decodeQuestions(undo: unknown, askedRestart: unknown) {
  const restart = askedRestart as { asked_by: string | null } | undefined;
  const row = undo as
    | { undo_id: string; asked_by: string | null; saved: boolean; needs_you: boolean }
    | undefined;
  return {
    ...(row && {
      undo: {
        undoId: row.undo_id,
        ...(row.saved && { saved: true as const }),
        ...(row.asked_by !== null && { askedBy: row.asked_by }),
        needsYou: row.needs_you,
      },
    }),
    ...(restart && { restart: restart.asked_by === null ? {} : { askedBy: restart.asked_by } }),
  };
}
