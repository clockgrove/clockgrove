import { ownerOf, sameOwner } from "@clockgrove/domain";
import { actSubjects } from "./close-up.js";
// Where a visitor of a living world now is, as one answer the factory makes a picture and a sound
// clip from (issue 2187). It holds what their own look tells and nothing more.

import {
  burningSpaces,
  heardStandingSounds,
  livingTurnAnswer,
  lookAsVisitor,
  nameReading,
  playerAbilities,
  rosterFacts,
  visitorBodySenses,
  visitorHandle,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";

import { latestDoorWitness, withClientTransaction } from "@clockgrove/persistence";
import type { VisitorPolicy } from "@clockgrove/world-pack-sdk";
import { radioRecord } from "./turn-radio.js";
import { type LivingScene, livingLook, visibleLook } from "./visitor-look.js";
import type { Look, SightedRead } from "./visitor-looks/family.js";
import { peopleHere } from "./visitor-looks/people.js";
import { narratorOf } from "./visitors.js";

// Use the kernel's original ids, before public handles or grouped placements obscure them.
function shelfPrivacy(
  { policy, observer }: SightedRead["sight"],
  { made, shown, inView, lighting, carried }: LivingScene,
  people: readonly string[],
) {
  const persona = observer.personaId;
  const personas = people.filter((id) => id !== persona);
  const things = made.map(({ id }) => id);
  const privateSubjects: { handle: string; source?: string }[] = made.map(({ id }) => ({
    handle: id,
    source: id,
  }));
  const privateLight = lighting.light === "illuminated" && carried.some((item) => item.lit);
  const placed = new Set<string>();
  for (const id of shown.keys()) {
    const seen = inView.get(id)!;
    if (seen.held) continue;
    placed.add(id);
    // A held container can still be named by a visible child.
    const parent = seen.entity.containment?.containerId;
    if (parent && shown.has(parent)) placed.add(parent);
  }
  for (const id of placed) {
    const seen = inView.get(id)!;
    const thing = shown.get(id)!;
    const item = visitorItemById(policy, id)!;
    if (seen.entity.made || item.media?.mediaId !== undefined) {
      things.push(id);
      privateSubjects.push({ handle: thing.id, source: id });
    }
    // A find lying openly in the light no longer requires this visitor's knowledge.
    if (item.discoverBy || item.group) {
      const ordinary = visitorItem(policy, undefined, item, lighting.light !== "dark", seen.entity);
      if (ordinary?.id !== thing.id) privateSubjects.push({ handle: thing.id });
    }
  }
  const personal = privateLight || personas.length > 0 || privateSubjects.length > 0;
  return {
    persona,
    personas,
    things,
    personal,
    ...(personal && { privateLight, privateSubjects }),
  };
}

/** Match the last attributed act at this read's head to identifiable subjects of this look. */
async function paintingFocus(
  { client, authorization, visitor, head, state, sight: { policy, observer } }: SightedRead,
  { shown, made, lighting }: LivingScene,
) {
  const { rows } = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
      client.query(
        `SELECT payload FROM clockgrove.events
     WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4
       AND partition_sequence<=$5 AND principal_id=$6 AND attribution->>'worldMembershipId'=$7
       AND attribution->>'personaId'=$8 AND NOT payload ? 'kernelEvent'
     ORDER BY partition_sequence DESC LIMIT 1`,
        [
          visitor.tenantId,
          visitor.worldId,
          visitor.timelineId,
          visitor.partitionId,
          head.toString(),
          authorization.principalId,
          visitor.worldMembershipId,
          visitor.personaId,
        ],
      ),
  );
  const payload = (
    rows[0] as { payload: { action?: object; effect?: { transition?: object } } } | undefined
  )?.payload;
  const touched = new Set(
    [payload, payload?.action, payload?.effect?.transition].flatMap((value) =>
      value && typeof value === "object" ? actSubjects(value) : [],
    ),
  );
  const mine = { kind: "persona", personaId: observer.personaId } as const;
  const focus = made.filter(({ id }) => touched.has(id)).map(({ id }) => id);
  for (const [id, thing] of shown) {
    const item = visitorItemById(policy, id);
    if (!item || visitorHandle(policy, item) !== thing.id || lighting.light === "dark") continue;
    const found = ownerOf(state, policy.ownership, id);
    if (touched.has(id) || (found?.owner && found.by !== "kept" && sameOwner(found.owner, mine)))
      focus.push(thing.id);
  }
  return focus;
}

function turnFacts(
  perception: Look,
  scene: LivingScene,
  people: readonly string[],
  doorSequence: string,
) {
  const { visitor, state, sight } = perception;
  const { policy, observer } = sight;
  const hearing = visitorBodySenses(policy).includes("hearing");
  return {
    ok: true as const,
    partitionId: visitor.partitionId,
    shelfPrivacy: shelfPrivacy(sight, scene, people),
    hearing,
    doorSequence: hearing && policy.fastenings?.length ? doorSequence : "0",
    answer: {
      ...livingTurnAnswer(
        scene,
        visitor.worldId,
        observer.personaId,
        sight.moves,
        people.map(perception.person),
      ),
      ...rosterFacts(perception, people),
      ...(policy.bodies && { abilities: playerAbilities(policy, state, visitor) }),
      ...narratorOf(policy),
    },
  };
}

/** Only private owner replies carry these facts, never the public scene. */
export async function joinedTurn(perception: Look) {
  const { allowedMedia = [], guestMedia = [] } = perception.sight.policy as VisitorPolicy;
  return {
    allowedMedia,
    guestMedia,
    ...turnFacts(
      perception,
      livingLook(perception),
      await peopleHere(perception),
      perception.requests!.doorSequence,
    ),
  };
}
export type JoinedTurn = Awaited<ReturnType<typeof joinedTurn>>;

export async function readVisitorTurn(
  read: SightedRead,
  painting = false,
): Promise<
  | {
      readonly ok: true;
      readonly answer: { guestId: string; moves: number } & Record<string, unknown>;
      readonly radio: object;
      readonly focus?: string[];
      readonly shelfPrivacy: ReturnType<typeof shelfPrivacy>;
      readonly partitionId: string;
      readonly doorSequence: string;
      readonly hearing: boolean;
    }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  const { visitor, sight: raw } = read;
  const base = lookAsVisitor(raw.policy, raw.anchor, read.state, raw.possessions, raw.observer);
  if (!base.ok) return base;
  const perception = await visibleLook(
    { ...read, view: base, watching: false, clockPolicy: undefined },
    read.context,
  );
  const { state, sight } = perception;
  const scene = livingLook(perception);
  const { view, residents, carried, made } = scene;
  const people = await peopleHere({ ...perception, view });
  const { policy, observer } = sight;
  const hearing = visitorBodySenses(policy).includes("hearing");
  const doorSequence =
    hearing && policy.fastenings?.length
      ? await latestDoorWitness(read.client, read.authorization, visitor, read.head)
      : "0";
  const visitors = people.map(read.person);
  const radio = radioRecord({
    place: {
      id: view.spaceId,
      name: view.name,
      ...nameReading(view),
      description: view.description,
    },
    people: visitors,
    carried,
    residents,
    things: view.entities,
    made,
    inventory: carried.map(({ id }) => id),
    ...(hearing
      ? {
          heard: heardStandingSounds(
            policy,
            view.spaceId,
            new Set(burningSpaces(state, observer.senses, policy)),
            state,
          ),
        }
      : { withoutHearing: true }),
  });
  return {
    ...turnFacts(perception, scene, people, doorSequence),
    ...(painting && { focus: await paintingFocus(perception, scene) }),
    radio,
  };
}
