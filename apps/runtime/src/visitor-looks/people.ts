import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import {
  nameReading,
  screenedByCover,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
  visitorRoomSight,
} from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  presentVisitors,
  recognitionVisit,
} from "@clockgrove/persistence";
import {
  readScenePerceptions,
  recognisesVisitorsAt,
  type SceneFeedStart,
} from "../scene-perceptions.js";
import { visibleLook } from "../visitor-look.js";
import type { Look, SightedRead } from "./family.js";

function withoutSight({ sight, view, state }: Look) {
  return !visitorRoomSight(sight.policy, view.spaceId, state, sight.observer.senses).visible;
}

/** Only direct holdings of people this look already recognises by sight. */
export function visiblePeople(look: Look, people: readonly string[]) {
  const { sight, view, person, state } = look;
  if (withoutSight(look)) return people.map(person);
  const carried = new Map<string, { id: string; name: string }[]>();
  for (const thing of state.entities) {
    const holder = thing.heldBy;
    if (
      holder?.kind !== "persona" ||
      thing.spaceId !== view.spaceId ||
      thing.containment?.containerId
    )
      continue;
    const item = visitorItemById(sight.policy, thing.objectId);
    if (!item?.discoverBy) continue;
    const items = carried.get(holder.personaId) ?? [];
    items.push({ id: visitorHandle(sight.policy, item), name: item.name, ...nameReading(item) });
    carried.set(holder.personaId, items);
  }
  return people.map((id) => ({
    ...person(id),
    ...(carried.has(id) && { carrying: carried.get(id) }),
  }));
}

// Sensing and care use the same authorised roster within a single look.
const rosters = new WeakMap<Look, ReturnType<typeof presentVisitors>>();

// Keep enough starts for a small group to take turns, bounding retained world images.
// An eviction only costs a reconstruction from a snapshot or the partition origin.
const recentPlayers = 8;
function playerKey(
  {
    tenantId,
    worldId,
    timelineId,
    spaceId,
  }: Pick<Look["visitor"], "tenantId" | "worldId" | "timelineId" | "spaceId">,
  { worldMembershipId, personaId }: Pick<Look["visitor"], "worldMembershipId" | "personaId">,
  principalId: string,
) {
  return JSON.stringify([
    tenantId,
    worldId,
    timelineId,
    spaceId,
    worldMembershipId,
    personaId,
    principalId,
  ]);
}

const remembered = new Map<
  string,
  {
    start: SceneFeedStart;
    names: ReadonlySet<string>;
    partition: string;
    pack: string;
    entry: string;
    undone: string | null;
  }
>();

export function recognitionHint(...player: Parameters<typeof playerKey>) {
  const previous = remembered.get(playerKey(...player));
  if (!previous) return undefined;
  const { partition, pack, entry, undone, start } = previous;
  return { partition, pack, entry, undone, sequence: start.sequence.toString() };
}

/** Reuse the scene's actual recipients and detail at each event, without consuming their feed. */
export async function recognisedLook<T extends Look>(
  look: T,
  history?: Pick<SightedRead, "reader" | "context"> & Partial<Pick<SightedRead, "stored">>,
): Promise<T & Look> {
  look = await visibleLook(look, history?.context);
  if (!withoutSight(look)) return look;
  const introductions = await introductionsAt(look, history);
  return {
    ...look,
    introductions,
    person: (id: string) =>
      introductions.has(id) ? look.person(id) : { id, name: "Someone", kind: "visitor" },
  };
}

/** The same perception history governs whom a look and typed words can name in darkness. */
export async function introductionsAt(
  look: Pick<
    Look,
    "client" | "visitor" | "authorization" | "head" | "state" | "resources" | "requests"
  > & { sight: Pick<Look["sight"], "policy"> },
  history?: Pick<SightedRead, "reader" | "context"> & Partial<Pick<SightedRead, "stored">>,
) {
  const { client, visitor, authorization, head, sight } = look;
  const introductions = new Set<string>([visitor.personaId]);
  if (
    history?.context.privacyCeiling.allowedCategories.includes("public_scene") &&
    (!history.stored ||
      history.stored.document.state.visitors?.some((body) => body.personaId !== visitor.personaId))
  ) {
    const { reader, context, stored } = history;
    const key = playerKey(visitor, visitor, authorization.principalId);
    const previous = remembered.get(key);
    const pack = look.resources.contentHash;
    // A typed act at the exact head of its look already has the complete roster.
    if (
      !look.requests &&
      !stored &&
      previous?.partition === visitor.partitionId &&
      previous.pack === pack &&
      previous.start.sequence === head
    )
      return previous.names;
    const visit = look.requests
      ? look.requests.visit
      : await recognitionVisit(client, authorization, visitor, head);
    if (visit && visit.after <= head) {
      const { tenantId, worldId, timelineId, spaceId, partitionId } = visitor;
      const cached =
        previous &&
        previous.partition === partitionId &&
        previous.pack === pack &&
        previous.entry === visit.entry &&
        previous.undone === visit.undone &&
        previous.start.sequence <= head
          ? previous
          : undefined;
      if (cached) {
        for (const name of cached.names) introductions.add(name);
      }
      const senses = visitorBodySenses(sight.policy);
      if (cached?.start.sequence !== head) {
        const result = await readScenePerceptions(
          client,
          reader,
          context,
          {
            principalId: authorization.principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: {
              tenantId,
              worldId,
              timelineId,
              spaceId,
              privacyClass: "public_scene",
              interest: NO_SCENE_INTEREST,
            },
          },
          {
            ...(stored && { stored }),
            artifacts: reader.historyArtifacts ?? new PostgreSqlArtifactStore(client),
            after: cached?.start.sequence ?? visit.after,
            ...(cached && { start: cached.start, cursor: cached.start.cursor }),
            describe: false,
            cues: [],
            guestEvidence: {
              lookResources: look.resources,
              ...(cached &&
                look.requests?.replay?.from === cached.start.sequence && {
                  replay: look.requests.replay,
                  muted: look.requests.muted,
                }),
              ...(!stored && {
                glance: {
                  partitionId,
                  packContentHash: look.resources.contentHash,
                  coveredHeadSequence: head,
                  document: { state: look.state },
                },
              }),
              page: { through: head, complete: () => false },
              introduced(id) {
                introductions.add(id);
              },
              joined() {
                introductions.clear();
                introductions.add(visitor.personaId);
              },
              perceived(frame, _sequence, source, category, subject, _said, people) {
                if (frame.detailLevel !== "full") return;
                if (frame.modality === "sound" && !senses.includes("hearing")) return;
                if ("speech" in frame && frame.speech && !source.residentSpeaker)
                  introductions.add(frame.speech.speakerPersonaId);
                if (subject) introductions.add(subject.personId);
                // Joint actions can give a helper an anonymous “Someone” even with a known load.
                if (category === "together") return;
                for (const one of people ?? [])
                  if (one.kind === "persona") introductions.add(one.personaId);
              },
            },
          },
        );
        // An undo between the look and recognitionVisit can put an older image
        // under the new line's key. A post-undo head is past the taken-back stretch.
        if (
          (visit.undone === null || head > BigInt(visit.undone)) &&
          result.start?.sequence === head &&
          result.frames.length === 0
        ) {
          remembered.delete(key);
          remembered.set(key, {
            partition: partitionId,
            pack,
            entry: visit.entry,
            undone: visit.undone,
            start: result.start,
            names: introductions,
          });
          if (remembered.size > recentPlayers) remembered.delete(remembered.keys().next().value!);
        }
      }
    }
  }
  return introductions;
}

export async function peopleHere(
  look: Look,
  sightOnly = false,
): ReturnType<typeof presentVisitors> {
  const { client, authorization, visitor, state, resources, view, sight, introductions } = look;
  if (!sight.beside?.length) return [];
  const dark = withoutSight(look);
  if (
    dark
      ? sightOnly || !introductions
      : !recognisesVisitorsAt(state, resources, view.spaceId, visitor.personaId, "sight")
  )
    return [];
  const previous = rosters.get(look);
  if (previous) return previous;
  const beside = sight.beside.filter(
    (body) =>
      (!dark || introductions?.has(body.personaId)) &&
      !screenedByCover(state, view.spaceId, body.coverId),
  );
  const people = look.requests
    ? Promise.resolve(look.requests.present(beside))
    : presentVisitors(client, authorization, visitor, beside);
  rosters.set(look, people);
  return people;
}
