import type {
  RecordedPlaceEvent,
  RuntimeAuthorizationContext,
  WorldPartitionScope,
} from "@clockgrove/application";
import { isForOtherPlaces, PLACE_MESSAGE_EVENTS, refusedDeparture } from "@clockgrove/application";
import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { installAuthorization, withClientTransaction } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";

/** Decision: a place's inputs one delivery looks back over, for any a later one overtook. */
const WORLD_INPUTS_READ = 64;

/** What a committed command recorded that another place answers. */
export interface PlaceEvents {
  readonly authorization: RuntimeAuthorizationContext;
  readonly scope: WorldPartitionScope & { readonly spaceId: SpaceId };
  /** In their place's order, each refusal with the departure it answers. */
  readonly events: readonly {
    readonly event: RecordedPlaceEvent;
    readonly departed?: RecordedPlaceEvent;
  }[];
}

const COLUMNS = `event.event_id, event.command_id, event.event_type, event.world_id, event.timeline_id, event.space_id,
  event.partition_id, event.partition_sequence::text AS partition_sequence,
  event.simulation_time::text AS simulation_time, event.payload,
  event.attribution->>'causalRootActionId' AS root_action`;

function placeEvent(value: unknown): RecordedPlaceEvent {
  const row = record(value, "place event");
  return {
    eventId: decodeOpaqueId(text(row, "event_id"), "EventId"),
    commandId: decodeOpaqueId(text(row, "command_id"), "CommandId"),
    type: text(row, "event_type"),
    spaceId: text(row, "space_id"),
    simulationTime: BigInt(text(row, "simulation_time")),
    payload: row.payload,
    rootActionId: decodeOpaqueId(text(row, "root_action"), "ActionId"),
  };
}

/**
 * What the command behind a `world-reactions` dispatch recorded for other places, read from the
 * journal under the world's own principal; `undefined` when nothing did, which most commands leave.
 * A clock or weather input brings with it those before it that a place has not answered, so each place
 * records them in the first place's order whatever order their dispatches come in.
 */
export function readPlaceEvents(
  client: PostgreSqlClient,
  tenantId: RuntimeAuthorizationContext["tenantId"],
  dispatchId: string,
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
      `SELECT ${COLUMNS} FROM clockgrove.event_dispatches AS dispatch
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
    const events: { event: RecordedPlaceEvent; departed?: RecordedPlaceEvent }[] = [];
    if (crossings.length < own.length) {
      const inputs = await client.query(
        `SELECT recent.* FROM (
           SELECT ${COLUMNS}, event.partition_sequence AS sequence FROM clockgrove.events AS event
            WHERE event.tenant_id = $1 AND event.timeline_id = $2 AND event.partition_id = $3
              AND event.event_type IN ('ClockPolicyChanged', 'weather.changed')
              AND (event.event_type = 'weather.changed'
                OR event.payload->>'reason' IN ('PauseWorld', 'ResumeWorld', 'SetClockPolicy', 'place.clock'))
              AND event.partition_sequence <= $4::bigint
            ORDER BY event.partition_sequence DESC LIMIT ${WORLD_INPUTS_READ}) AS recent
          WHERE (SELECT count(*) FROM clockgrove.events AS answer
                  WHERE answer.tenant_id = $1 AND answer.causation_id = recent.event_id
                    AND answer.partition_id <> $3 AND answer.event_type = recent.event_type) <
                (SELECT count(*) - 1 FROM clockgrove.partition_states AS place
                  WHERE (place.tenant_id, place.world_id, place.timeline_id) = ($1, $5, $2))
          ORDER BY recent.sequence`,
        [
          tenantId,
          scope.timelineId,
          scope.partitionId,
          text(row, "partition_sequence"),
          scope.worldId,
        ],
      );
      for (const value of inputs.rows) events.push({ event: placeEvent(value) });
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
    return events.length === 0 ? undefined : { authorization, scope, events };
  });
}
