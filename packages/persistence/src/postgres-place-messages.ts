import type {
  RecordedPlaceEvent,
  RuntimeAuthorizationContext,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  crossingPlayer,
  isForOtherPlaces,
  PLACE_MESSAGE_EVENTS,
  refusedDeparture,
} from "@clockgrove/application";
import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { readMemberships } from "./postgres-place-elsewhere.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { installAuthorization, withClientTransaction } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";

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
    /** Why the traveller may no longer come in: the player who goes has lost their membership there. */
    readonly refuse?: string;
  }[];
  /** There are more inputs: the next read goes on after this one. */
  readonly after?: bigint;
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
    const events: { event: RecordedPlaceEvent; departed?: RecordedPlaceEvent; refuse?: string }[] =
      [];
    const inputs = own.filter(({ type }) => !type.startsWith("place."));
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
      const as = crossingPlayer(event);
      if (as !== undefined) {
        const theirs = await readMemberships(client, scope, as.principalId);
        const member = theirs.some((one) => one.worldMembershipId === as.worldMembershipId);
        events.push({ event, ...(!member && { refuse: "place.no-membership" }) });
        continue;
      }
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
    return events.length === 0
      ? undefined
      : { authorization, scope, events, ...(next !== undefined && { after: next }) };
  });
}
