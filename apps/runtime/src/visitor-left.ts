import { sentenceName } from "@clockgrove/contracts";
import { guestCitation } from "./guest-citations.js";
// Who left a photo, recording or film a visitor has in reach, and when, from the world's own
// recorded events (issue 1931): the one that last put it down and the one that brought it in. Then who
// wrote on it or tore it up, and what it answers or is answered by (issue 1932).

import type { ArtifactStore } from "@clockgrove/application";
import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  leftSentence,
  markSentence,
  nameReading,
  resolveVisitorTarget,
  visitorDark,
  visitorHandle,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import {
  type HydratedWorldOwner,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  thingLeavings,
  visitorSince,
} from "@clockgrove/persistence";
import { subjectName } from "./scene-damage.js";
import { placedThing, residentHolding } from "./scene-friends.js";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { behaviorPolicy, type VisitorPlotRead } from "./visitor-plot.js";
import { worldAuthorization } from "./world-commands.js";

const DAY_MS = 86_400_000n;

/** World time as the world's own day and the hour of it: "Day 2 09:30". */
function worldTime(time: bigint, dayLength: bigint): string {
  const minutes = ((time % dayLength) * 1440n) / dayLength;
  const pad = (value: bigint) => String(value).padStart(2, "0");
  return `Day ${time / dayLength + 1n} ${pad(minutes / 60n)}:${pad(minutes % 60n)}`;
}

type Read = Pick<
  VisitorPlotRead,
  "authorization" | "head" | "state" | "resources" | "personaId" | "sight"
> & {
  readonly perceivedMedia: (objectId: string) => ReturnType<typeof perceivedMedia>;
  readonly visitor: Parameters<typeof thingLeavings>[2];
  readonly person: (personaId: string) => { readonly id: string; readonly name: string };
};

/** Stream the same history as the visitor feed without advancing it or retaining its frames. */
export async function perceivedMedia(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore,
  context: TrustedExecutionContext,
  scope: RuntimeScope,
  stored: HydratedWorldOwner,
  objectId: string,
) {
  const history: {
    ids: string[];
    placement?: {
      eventId: string;
      act: "drop" | "recalled" | "give" | "placeInContainer";
      personaId: string;
      simulationTime: bigint;
      resident?: Parameters<typeof nameReading>[0] & { readonly id: string; readonly name: string };
    };
  } = { ids: [] };
  const { personaId, worldMembershipId, principalId } = context;
  if (!personaId || !worldMembershipId) return history;
  const since = await visitorSince(
    client,
    {
      ...worldAuthorization(context),
      callerKind: context.callerKind,
      authentication: context.authentication,
    },
    { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId },
  );
  if (since === undefined) return history;

  await readScenePerceptions(
    client,
    reader,
    context,
    {
      principalId,
      acknowledgedRevision: null,
      connectionVersion: 1,
      audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
    },
    {
      artifacts,
      after: since - 1n,
      stored,
      describe: false,
      cues: [],
      mediaHistory: {
        objectId,
        perceived(event) {
          history.ids.push(event.eventId);
          if (placedThing(event) === objectId) delete history.placement;
        },
        placed(event, act, id, resident) {
          history.placement = {
            eventId: event.eventId,
            act,
            personaId: id,
            simulationTime: event.simulationTime,
            ...(resident && { resident }),
          };
        },
      },
    },
  );
  return history;
}

/** Refused, saying nothing of what is there, for a thing the visitor can't tell or reach. */
export async function readVisitorLeft(
  client: Parameters<typeof thingLeavings>[0],
  read: Read,
  target: string,
  before?: string,
) {
  const { sight, state, personaId } = read;
  const { policy, anchor, possessions, observer } = sight;
  if (anchor === null)
    return {
      ok: false,
      error: "visitor-absent",
      reason: "Join the world first, then ask about something in front of you.",
    } as const;
  const resolved = resolveVisitorTarget(
    policy,
    { state, possessions: possessions ?? [] },
    { ...observer, spaceId: anchor },
    target,
  );
  // What a resident here holds is out of reach, but not forgotten by whoever saw it left.
  const lit = !visitorDark(policy, anchor, state, observer.senses);
  const carried = resolved.ok
    ? []
    : state.entities.filter(({ objectId, spaceId }) => {
        if (spaceId !== anchor || !residentHolding(state, objectId)) return false;
        const held = visitorItemById(policy, objectId);
        const view = held && visitorItem(policy, observer, held, lit);
        return view?.id === target || view?.name === target;
      });
  const refusal = resolved.ok
    ? undefined
    : ({ ok: false, error: resolved.code, reason: resolved.reason } as const);
  const objectId = resolved.ok
    ? resolved.objectId
    : carried.length === 1
      ? carried[0]!.objectId
      : undefined;
  if (!objectId) return refusal!;
  const item = visitorItemById(policy, objectId);
  if (refusal && !item?.media) return refusal;
  if (!item?.media)
    return {
      ok: false,
      error: "not-media",
      reason: "Ask this about a photo, a recording or a film.",
    } as const;
  const thing = sentenceName(item);
  const dayLength = behaviorPolicy(read.resources)?.environment?.dayLengthMs ?? DAY_MS;
  const { ids, placement } = await read.perceivedMedia(objectId);
  if (refusal && !ids.length && !placement) return refusal;
  const { leavings, marks, earlier } = await thingLeavings(
    client,
    read.authorization,
    read.visitor,
    objectId,
    read.head,
    before,
    ids,
  );
  const person = (id: string) =>
    id === personaId ? { ...read.person(id), name: "You" } : read.person(id);
  const known = placement
    ? [...leavings.filter((entry) => entry.act === "brought"), placement]
    : leavings;
  const causes = known.map(({ eventId, act, personaId: id, simulationTime }) => {
    const by =
      placement?.resident && eventId === placement.eventId
        ? {
            id,
            name: placement.resident.name,
            ...nameReading(placement.resident),
            kind: "inhabitant" as const,
          }
        : person(id);
    const at = worldTime(simulationTime, dayLength);
    const category = act === "brought" ? "brought" : "left";
    return {
      eventId: guestCitation(eventId),
      category,
      by,
      at,
      text: leftSentence(thing, { act, who: subjectName(by), when: at }),
    } as const;
  });
  const last = causes.at(-1);
  const marked = marks.map(({ eventId, act, personaId: id, simulationTime, other }) => {
    const by = person(id);
    const at = worldTime(simulationTime, dayLength);
    const linked = other === null ? undefined : visitorItemById(policy, other);
    return {
      eventId: guestCitation(eventId),
      category: act,
      by,
      at,
      // The other thing, wherever it now is: its id, and what kind of thing it is.
      ...(linked && { thing: { id: visitorHandle(policy, linked), name: linked.name } }),
      text: markSentence(thing, {
        act,
        who: by.name,
        when: at,
        other: linked && sentenceName(linked),
      }),
    } as const;
  });
  return {
    ok: true,
    // As the look shows it, so a hidden thing's own id is never told.
    thing: { id: visitorHandle(policy, item), name: item.name },
    by: last?.by ?? null,
    at: last?.at ?? null,
    text: last?.text ?? `You did not see who left ${thing} here.`,
    causes: [...causes, ...marked],
    ...(!causes.length && !marked.length && { unknown: true }),
    ...(earlier !== undefined && { earlier }),
  } as const;
}
