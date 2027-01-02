import type {
  RecordedPlaceEvent,
  RuntimeAuthorizationContext,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  type AnsweredOn,
  CLOCK_POLICY_CHANGED,
  cargoAfterUndo,
  decodeCanonicalNode,
  encodeCanonicalNode,
  isForOtherPlaces,
  PLACE_MESSAGE_EVENTS,
  refusedDeparture,
  VISITOR_COMMONS,
  VISITOR_ENDED,
  VISITOR_TRANSITION,
} from "@clockgrove/application";
import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { PlaceDeparture } from "@clockgrove/domain";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { installAuthorization, withClientTransaction } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";
import { KEPT_ON_WAY } from "./undo-crossing.js";

const WORLD_INPUTS = new Set<string>([CLOCK_POLICY_CHANGED, "weather.changed"]);

/** Decision: the world's inputs one read hands on; a place that missed more takes them page by page. */
const WORLD_INPUTS_READ = 64;

/** What a committed command recorded that another place answers. */
export interface PlaceEvents {
  readonly authorization: RuntimeAuthorizationContext;
  readonly scope: WorldPartitionScope & { readonly spaceId: SpaceId };
  /** In their place's order, each refusal with the departure it answers. */
  readonly events: readonly {
    readonly event: RecordedPlaceEvent;
    readonly departed?: RecordedPlaceEvent;
    readonly line?: AnsweredOn;
  }[];
  /** The line of a world that can go back. It is read with the first event, so whatever an undo changes
   * between that and the last leaves an older line here, on which nothing is answered. */
  readonly undoLine?: bigint;
  /** There are more inputs: the next read goes on after this one. */
  readonly after?: bigint;
}

/** A clock's change that an undo left on its way tells of the clock as that undo set it going again. */
const COLUMNS = `event.event_id, event.command_id, event.event_type, event.world_id, event.timeline_id, event.space_id,
  event.partition_id, event.partition_sequence::text AS partition_sequence,
  event.simulation_time::text AS simulation_time,
  CASE event.event_type WHEN 'ClockPolicyChanged' THEN coalesce((
    SELECT jsonb_set(event.payload, '{clockPolicy}', undo.payload->'clockPolicy') FROM clockgrove.events AS undo
     WHERE (undo.tenant_id, undo.timeline_id, undo.partition_id) = (event.tenant_id, event.timeline_id, event.partition_id)
       AND undo.partition_sequence > event.partition_sequence
       AND undo.event_type = 'ClockPolicyChanged' AND undo.payload->>'reason' = 'Undo'
     ORDER BY undo.partition_sequence DESC LIMIT 1), event.payload) ELSE event.payload END AS payload,
  CASE WHEN event.event_type = 'place.departed' THEN ${KEPT_ON_WAY} END AS undo,
  event.principal_id, event.attribution->>'personaId' AS persona_id,
  event.attribution->>'causalRootActionId' AS root_action`;

function placeEvent(value: unknown): RecordedPlaceEvent {
  const row = record(value, "place event");
  let payload = row.payload;
  if (row.undo != null) {
    const node = record(payload, "departure");
    const event = decodeCanonicalNode(node.kernelEvent) as { payload: PlaceDeparture };
    const cargo = cargoAfterUndo(event.payload.cargo, row.undo);
    if (cargo !== event.payload.cargo)
      payload = {
        ...node,
        kernelEvent: encodeCanonicalNode({ ...event, payload: { ...event.payload, cargo } }),
      };
  }
  return {
    eventId: decodeOpaqueId(text(row, "event_id"), "EventId"),
    commandId: decodeOpaqueId(text(row, "command_id"), "CommandId"),
    type: text(row, "event_type"),
    spaceId: text(row, "space_id"),
    simulationTime: BigInt(text(row, "simulation_time")),
    payload,
    ...(row.event_type === VISITOR_TRANSITION && {
      player: {
        principalId: decodeOpaqueId(text(row, "principal_id"), "PrincipalId"),
        personaId: decodeOpaqueId(text(row, "persona_id"), "WorldPersonaId"),
      },
    }),
    rootActionId: decodeOpaqueId(text(row, "root_action"), "ActionId"),
  };
}

/**
 * What the command behind a `world-reactions` dispatch recorded for other places, read from the
 * journal under the world's own principal; `undefined` when nothing did, which most commands leave.
 * A clock or weather input of the first place brings with it all before it that some place has not
 * answered, the oldest first, so each place records them in the first place's order whatever order
 * their dispatches come in and however long one was away.
 */
export function readPlaceEvents(
  client: PostgreSqlClient,
  tenantId: RuntimeAuthorizationContext["tenantId"],
  dispatchId: string,
  after?: bigint,
): Promise<PlaceEvents | undefined> {
  return withClientTransaction(client, {}, async () => {
    const resolved = await client.query(
      "SELECT clockgrove.world_reaction_principal($1, $2) AS principal_id",
      [tenantId, dispatchId],
    );
    const principal = record(resolved.rows[0], "dispatch authority").principal_id;
    if (principal === null) return undefined;
    const authorization: RuntimeAuthorizationContext = {
      tenantId,
      principalId: decodeOpaqueId(principal, "PrincipalId"),
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    };
    await installAuthorization(client, authorization);
    const found = await client.query(
      `SELECT ${COLUMNS}, (SELECT line.line::text FROM clockgrove.undo_lines AS line
                WHERE (line.tenant_id, line.timeline_id) = (event.tenant_id, event.timeline_id)) AS undo_line
         FROM clockgrove.event_dispatches AS dispatch
         JOIN clockgrove.events AS anchor USING (tenant_id, event_id)
         JOIN clockgrove.events AS event
           ON event.tenant_id = anchor.tenant_id AND event.command_id = anchor.command_id
        WHERE dispatch.tenant_id = $1 AND dispatch.dispatch_id = $2 AND event.event_type = ANY ($3::text[])
        ORDER BY event.partition_sequence`,
      [tenantId, dispatchId, PLACE_MESSAGE_EVENTS],
    );
    const last = found.rows.at(-1);
    if (last === undefined) return undefined;
    const row = record(last, "place event");
    const scope = {
      tenantId,
      worldId: decodeOpaqueId(text(row, "world_id"), "WorldId"),
      timelineId: decodeOpaqueId(text(row, "timeline_id"), "TimelineId"),
      partitionId: decodeOpaqueId(text(row, "partition_id"), "PartitionId"),
      spaceId: decodeOpaqueId(text(row, "space_id"), "SpaceId"),
    };
    // A place's own speed and where play took its time are no other place's.
    const own = found.rows.map(placeEvent).filter(isForOtherPlaces);
    const crossings = own.filter(({ type }) => type.startsWith("place."));
    const events: { event: RecordedPlaceEvent; departed?: RecordedPlaceEvent }[] = own
      .filter(({ type }) => [VISITOR_COMMONS, VISITOR_TRANSITION, VISITOR_ENDED].includes(type))
      .map((event) => ({ event }));
    const inputs = own.filter((event) => WORLD_INPUTS.has(event.type));
    let next: bigint | undefined;
    if (inputs.length > 0) {
      const places = await client.query(
        `SELECT partition_id FROM clockgrove.partition_states
          WHERE (tenant_id, world_id, timeline_id) = ($1, $2, $3) ORDER BY space_id COLLATE "C"`,
        [tenantId, scope.worldId, scope.timelineId],
      );
      const [first, ...others] = places.rows.map((value) =>
        text(record(value, "place"), "partition_id"),
      );
      // Another place's own go to nobody but the first, which hands on what is for everyone.
      if (first !== scope.partitionId) for (const event of inputs) events.push({ event });
      else if (others.length > 0) {
        const unanswered = await client.query(
          `SELECT ${COLUMNS} FROM clockgrove.events AS event
            WHERE event.tenant_id = $1 AND event.timeline_id = $2 AND event.partition_id = $3
              AND event.event_type IN ('ClockPolicyChanged', 'weather.changed')
              AND (event.event_type = 'weather.changed'
                OR event.payload->>'reason' IN ('PauseWorld', 'ResumeWorld', 'SetClockPolicy', 'place.clock'))
              AND event.partition_sequence <= $4::bigint
              AND event.partition_sequence > coalesce($6::bigint, (
                SELECT min(coalesce(answered.sequence, 0)) FROM unnest($5::text[]) AS place(id)
                  LEFT JOIN LATERAL (
                    SELECT input.partition_sequence AS sequence FROM clockgrove.events AS answer
                      JOIN clockgrove.events AS input
                        ON input.tenant_id = answer.tenant_id AND input.event_id = answer.causation_id
                     WHERE answer.tenant_id = $1 AND answer.timeline_id = $2
                       AND answer.partition_id = place.id
                       AND answer.event_type IN ('ClockPolicyChanged', 'weather.changed')
                       AND answer.payload->>'reason' IS DISTINCT FROM 'Undo'
                       AND input.partition_id = $3
                     ORDER BY answer.partition_sequence DESC LIMIT 1) AS answered ON true))
            ORDER BY event.partition_sequence LIMIT ${WORLD_INPUTS_READ}`,
          [
            tenantId,
            scope.timelineId,
            scope.partitionId,
            text(row, "partition_sequence"),
            others,
            after?.toString() ?? null,
          ],
        );
        for (const value of unanswered.rows) events.push({ event: placeEvent(value) });
        if (unanswered.rows.length === WORLD_INPUTS_READ)
          next = BigInt(text(record(unanswered.rows.at(-1), "place event"), "partition_sequence"));
      }
    }
    for (const event of crossings) {
      if (event.type !== "place.refused") {
        events.push({ event });
        continue;
      }
      const departure = await client.query(
        `SELECT ${COLUMNS} FROM clockgrove.events AS event
          WHERE event.tenant_id = $1 AND event.event_id = $2`,
        [tenantId, refusedDeparture(event)],
      );
      events.push({ event, departed: placeEvent(departure.rows[0]) });
    }
    if (events.length === 0) return undefined;
    const undoLine = row.undo_line === null ? undefined : BigInt(text(row, "undo_line"));
    const lines = undoLine && (await answersTakenBack(client, tenantId, events));
    return {
      authorization,
      scope,
      events: events.map((one) => ({
        ...one,
        ...(undoLine !== undefined && {
          line: { undoLine, takenBack: (lines || undefined)?.get(one.event.eventId) ?? new Map() },
        }),
      })),
      ...(undoLine !== undefined && { undoLine }),
      ...(next !== undefined && { after: next }),
    };
  });
}

/** How many answers to each event undos took back, by the space the place that gave them is named by. */
async function answersTakenBack(
  client: PostgreSqlClient,
  tenantId: RuntimeAuthorizationContext["tenantId"],
  events: PlaceEvents["events"],
): Promise<ReadonlyMap<string, ReadonlyMap<string, number>>> {
  const { rows } = await client.query(
    `SELECT answer.causation_id, place.space_id, count(DISTINCT answer.command_id)::integer AS times
       FROM clockgrove.journal_events AS answer
       JOIN clockgrove.partition_states AS place USING (tenant_id, timeline_id, partition_id)
       JOIN clockgrove.taken_back AS gone USING (tenant_id, timeline_id, partition_id)
      WHERE answer.tenant_id = $1 AND answer.causation_id = ANY ($2::text[])
        AND answer.partition_sequence > gone.after_sequence AND answer.partition_sequence <= gone.through_sequence
      GROUP BY answer.causation_id, place.space_id`,
    [tenantId, events.map(({ event }) => event.eventId)],
  );
  const counted = new Map<string, Map<string, number>>();
  for (const value of rows) {
    const row = record(value, "answers taken back");
    const of = counted.get(text(row, "causation_id")) ?? new Map<string, number>();
    counted.set(text(row, "causation_id"), of.set(text(row, "space_id"), Number(row.times)));
  }
  return counted;
}
