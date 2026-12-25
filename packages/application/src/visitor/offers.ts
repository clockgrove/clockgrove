import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import type { WorldBehaviorPack, WorldState } from "@clockgrove/domain";
import {
  commonsVisitorMap,
  decideVisitorAction,
  lookAsVisitor,
  type VisitorMap,
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import type { VisitorAct } from "./act.js";
import type { VisitorPayload } from "./family.js";
import type { VisitorAsk, WordsRange } from "./operands.js";

/** Someone or something a visitor's look names. */
export interface Named {
  readonly id: string;
  readonly name: string;
}

/**
 * An act open to a visitor where they stand: the named command it is, and what it does in plain
 * words. Their own words can become no act but one of these.
 */
export interface VisitorOffer {
  /** The act by its kind and what it names, as the choice is recorded and told. */
  readonly act: { readonly kind: string } & Readonly<Record<string, string | number>>;
  /** The act as something to do: "go north to the gallery". */
  readonly says: string;
  /** What else helps the model tell it from other acts: never told to the player. */
  readonly hint?: string;
  readonly type: string;
  readonly payload: VisitorPayload;
  /** Said to this resident, who answers. */
  readonly resident?: Named;
  /** What the act's `action`, or its payload when it has none, still takes from their words. */
  readonly asks?: Readonly<Record<string, VisitorAsk>>;
  /** The payload field that is the player's sentence whole; a chosen act's payload holds it. */
  readonly whole?: "text";
  /** Where in their sentence the words this act writes on a thing stand: they are in no record. */
  readonly writes?: WordsRange;
  /** The player's words this act shows others, beside a line of speech. */
  readonly heard?: readonly string[];
  /** The invitations the act rewrites, as it was listed: it is refused once they have changed. */
  readonly invited?: ListedInvitations;
  /** It names something a look does not show, so nothing suggests it: only their own words can. */
  readonly unseen?: true;
  /** It is open wherever anyone stands, so it is no answer to someone looking for what to do here. */
  readonly everywhere?: true;
}

/** Who was invited into a room when an act was listed. */
export interface ListedInvitations {
  readonly spaceId: string;
  readonly personaIds: readonly string[];
}

/** What a visitor's look names beyond the locked state: read before the lock, so only named. */
export interface VisitorSurroundings {
  /** The other visitors in the room. */
  readonly people: readonly Named[];
  /** The residents who talk with this visitor. */
  readonly residents: readonly Named[];
  /** The photos and recordings this visitor passed at the media desk and may bring. */
  readonly passed: readonly { readonly item: string; readonly kind: "photo" | "sound" }[];
}

export interface SceneThing extends Named {
  readonly description: string;
  readonly objectId: ObjectId;
  readonly item: VisitorMap["entities"][number];
  readonly entity: WorldState["entities"][number];
  readonly held: boolean;
  /** Standing in the room itself, in no container. */
  readonly loose: boolean;
}

/** Everything the families list a visitor's acts from. */
export interface VisitorScene extends VisitorSurroundings {
  readonly act: VisitorAct;
  /** The player's own words. */
  readonly words: string;
  readonly behavior: WorldBehaviorPack["policy"];
  readonly policy: VisitorMap;
  readonly state: WorldState;
  readonly personaId: string;
  readonly spaceId: SpaceId;
  readonly place: { readonly name: string; readonly description: string };
  readonly exits: readonly { readonly name: string; readonly description: string }[];
  /** Each thing this visitor perceives here or carries, by the handle they name it by. */
  readonly things: readonly SceneThing[];
}

/** One offer: `payload` is the command's own fields. */
export function offer(
  act: VisitorOffer["act"],
  says: string,
  type: string,
  payload: object,
  asks?: VisitorOffer["asks"],
): VisitorOffer {
  return { act, says, type, payload: { schemaVersion: 1, ...payload }, ...(asks && { asks }) };
}

/** A thing as this visitor can name it apart from every other, or `undefined` where they cannot. */
export function namedApart(
  policy: VisitorMap,
  visitor: VisitorAct,
  objectId: string,
  lit: boolean,
  held = false,
): Pick<SceneThing, "id" | "name" | "description" | "item"> | undefined {
  const item = visitorItemById(policy, objectId);
  const view = item && visitorItem(policy, visitor, item, lit);
  // In the light a group hides which of its things is which; in the dark only what is carried or
  // found by touch or ear can be named.
  return item && view?.id === visitorHandle(policy, item) && (lit || held || item.discoverBy)
    ? { ...view, item }
    : undefined;
}

/** The kinds of thing the world lets anyone move. */
export const movableKinds = ({ mobility }: VisitorMap): ReadonlySet<string> =>
  new Set(mobility?.archetypes.flatMap((kind) => (kind.mobility === "anchored" ? [] : [kind.id])));

/** The scene an admitted act's visitor stands in, or `undefined` where a look shows nothing. */
export function visitorScene(
  act: VisitorAct,
  words: string,
  surroundings: VisitorSurroundings,
): VisitorScene | undefined {
  const { state, current, spaceId, personaId, senses } = act;
  // The rooms visitors build, and the town's hours, are part of where one can go.
  const policy = commonsVisitorMap(
    act.policy,
    state.commons,
    personaId,
    state.simulationTime,
    spaceId,
  );
  const look = lookAsVisitor(policy, spaceId, state, current.possessions, act);
  if (!look.ok) return undefined;
  const lit = !visitorDark(policy, spaceId, state, senses);
  const things = [...(visitorInView(policy, current, act, spaceId) ?? [])].flatMap(
    ([id, { entity, held, loose }]): SceneThing[] => {
      const view = namedApart(policy, act, id, lit, held);
      if (!view) return [];
      const { name, description, item } = view;
      return [
        { id: view.id, name, description, objectId: entity.objectId, item, entity, held, loose },
      ];
    },
  );
  // Darkness hides where the ways lead, but one this visitor could still take is theirs to name.
  const exits = lit
    ? look.exits.map(({ name, destination }) => ({ name, description: `to ${destination}` }))
    : (policy.spaces.find(({ id }) => id === spaceId)?.exits ?? []).flatMap(({ name }) =>
        decideVisitorAction(
          policy,
          spaceId,
          { kind: "move", exit: name },
          { state, senses, personaId },
        ).ok
          ? [{ name, description: "a way out, in the dark" }]
          : [],
      );
  return {
    ...surroundings,
    act,
    words,
    behavior: act.behavior.policy,
    policy,
    state,
    personaId,
    spaceId,
    place: { name: look.name, description: look.description },
    exits,
    things,
  };
}

/** Who may be given a thing here, by the name a gift takes: other visitors, and characters who accept gifts. */
export function giftTakers({
  people,
  things,
  policy,
}: Pick<VisitorScene, "people" | "things" | "policy">) {
  const accepts = policy.mobility?.acceptsGifts ?? [];
  return [
    ...people.map(({ id, name }) => ({ id, name, recipient: { kind: "persona", personaId: id } })),
    ...things
      .filter(({ objectId }) => accepts.includes(objectId))
      .map(({ id, name }) => ({ id, name, recipient: { kind: "character", objectId: id } })),
  ];
}
