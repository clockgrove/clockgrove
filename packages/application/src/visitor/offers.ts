import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import type { WorldBehaviorPack, WorldState } from "@clockgrove/domain";
import {
  ASH_DESCRIPTION,
  canOfferMatter,
  ceilingOf,
  hidesVisitorItems,
  identifiableItem,
  isAsh,
  lookAsVisitor,
  nameReading,
  UNSEEN,
  type VisitorMap,
  type VisitorObserver,
  visitorInView,
  visitorItem,
  visitorItemById,
  visitorRoomSight,
  waysToTry,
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
  /** A known operand outside the room. Its name confers no physical reach. */
  readonly elsewhere?: Named;
  /** What the act's `action`, or its payload when it has none, still takes from their words. */
  readonly asks?: Readonly<Record<string, VisitorAsk>>;
  /** The payload field that is the player's sentence whole; a chosen act's payload holds it. */
  readonly whole?: "text";
  /** Where in their sentence the words this act writes on a thing stand: they are in no record. */
  readonly writes?: WordsRange;
  /** The range refers to the sentence held across a clarification. */
  readonly clarifiedWriting?: true;
  /** The player's words this act shows others, beside a line of speech. */
  readonly heard?: readonly string[];
  /** The invitations the act rewrites, as it was listed: it is refused once they have changed. */
  readonly invited?: ListedInvitations;
  /** It names something a look does not show, so nothing suggests it: only their own words can. */
  readonly unseen?: true;
  /** It is open wherever anyone stands, so it is no answer to someone looking for what to do here. */
  readonly everywhere?: true;
  /** Suggest this local act after unmatched words. Use its own wording or a shorter invitation. */
  readonly suggestion?: true | string;
  /** What ending play this way means. Only an inferred choice needs confirmation. */
  readonly ending?: string;
  /** A words-only choice settled by the referee without sending a command. */
  readonly refusal?: { readonly code: string; readonly reason: string };
}

/** Who was invited into a room when an act was listed. */
export interface ListedInvitations {
  readonly spaceId: string;
  readonly personaIds: readonly string[];
}

/** What a visitor's look names beyond the locked state: read before the lock, so only named. */
export interface VisitorSurroundings {
  readonly peopleAt?: (state: WorldState, here: SpaceId, lit: boolean) => readonly Named[];
  /** The other visitors in the room. */
  readonly people: readonly Named[];
  /** The residents who talk with this visitor. */
  readonly residents: readonly Named[];
  /** The photos and recordings this visitor passed at the world and may bring. */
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

type OfferScene = VisitorScene & {
  /** A name alone suffices to examine, pick up or show something, even with hidden matter. */
  readonly perceived: readonly SceneThing[];
};

const offerScenes = new WeakMap<VisitorScene, OfferScene>();

/** All families share the same view, after any caller-specific narrowing of the scene. */
export function offersFrom(build: (scene: OfferScene) => readonly VisitorOffer[]) {
  return (scene: VisitorScene) => {
    let view = offerScenes.get(scene);
    if (!view) {
      const { things: perceived = [], act } = scene;
      let things = perceived;
      if (perceived.length) {
        const { policy, facts } = act.installed;
        const map = { ...policy, ...(facts && { facts }) };
        things = perceived.filter(({ entity }) => canOfferMatter(map, entity));
      }
      view = { ...scene, perceived, things };
      offerScenes.set(scene, view);
    }
    return build(view);
  };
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

/** Explain the other direction only to the reader. No command payload or suggestion. */
export function already(
  act: VisitorOffer["act"],
  says: string,
  type: string,
  reason: string,
): VisitorOffer {
  return { ...offer(act, says, type, {}), hint: reason, refusal: { code: "no-effect", reason } };
}

/** A thing as this visitor can name it apart from every other, or `undefined` where they cannot. */
export function namedApart(
  policy: VisitorMap,
  visitor: VisitorAct,
  objectId: string,
  lit: boolean,
  held = false,
  entity?: SceneThing["entity"],
): Pick<SceneThing, "id" | "name" | "description" | "item"> | undefined {
  const found = identifiableItem(policy, visitor, objectId, lit, held, entity);
  if (!found || !isAsh(visitor.state, objectId)) return found;
  const { id, name } = found.item;
  return {
    ...found,
    description: ASH_DESCRIPTION,
    item: { id, name, description: ASH_DESCRIPTION },
  };
}

/** Naming a thing by touch or sound does not reveal its visual description. */
export function visitorSight(
  policy: VisitorMap,
  state: WorldState,
  { spaceId, senses }: VisitorObserver & { readonly spaceId: SpaceId | null },
) {
  const lit = spaceId !== null && visitorRoomSight(policy, spaceId, state, senses).visible;
  const describe = (thing: Pick<SceneThing, "description">) => (lit ? thing.description : UNSEEN);
  return {
    lit,
    describe,
    named: (thing: Pick<SceneThing, "name" | "description">) => `${thing.name}: ${describe(thing)}`,
  };
}

/** A visible find can be named in its carrier's hands, but is never a loose target. */
export function carriedFinds(act: VisitorAct) {
  const { policy, current, spaceId } = act;
  const finds = new Map<string, Named & { item: VisitorMap["entities"][number] }>();
  if (!hidesVisitorItems(policy) || !visitorSight(policy, current.state, act).lit) return finds;
  for (const [id, seen] of visitorInView(policy, current, act, spaceId, undefined, true) ?? []) {
    if (!seen.carriedOpenly) continue;
    const item = visitorItemById(policy, id);
    if (!item?.discoverBy) continue;
    const view = visitorItem(policy, act, item, true, seen.entity, true);
    if (view) finds.set(id, { ...view, item });
  }
  return finds;
}

/** A movement offer still needs a mobility policy and is judged against its bindings. */
export const movable = (policy: VisitorMap, entity: SceneThing["entity"]) =>
  !!policy.mobility && ceilingOf(policy, entity.archetypeId) !== "anchored";

/** The scene an admitted act's visitor stands in, or `undefined` where a look shows nothing. */
export function visitorScene(
  act: VisitorAct,
  words: string,
  surroundings: VisitorSurroundings,
): VisitorScene | undefined {
  const { state, current, spaceId, personaId } = act;
  const { policy } = act;
  const look = lookAsVisitor(policy, spaceId, state, current.possessions, act);
  if (!look.ok) return undefined;
  const { lit, describe } = visitorSight(policy, state, act);
  const things = [...(visitorInView(policy, current, act, spaceId) ?? [])].flatMap(
    ([id, { entity, held, loose }]): SceneThing[] => {
      const view = namedApart(policy, act, id, lit, held, entity);
      if (!view) return [];
      const { name, item } = view;
      return [
        {
          id: view.id,
          name,
          description: describe(view),
          objectId: entity.objectId,
          item,
          entity,
          held,
          loose,
        },
      ];
    },
  );
  // A known way is still a target when it is held shut.
  const ways: typeof look.exits = waysToTry(policy, look, act, lit);
  const exits = ways.map(({ name, destination }) => ({
    name,
    description:
      destination !== undefined
        ? `to ${destination}`
        : lit
          ? "a way out"
          : "a way out, in the dark",
  }));
  return {
    ...surroundings,
    people: surroundings.peopleAt
      ? spaceId
        ? surroundings.peopleAt(state, spaceId, lit)
        : []
      : surroundings.people,
    residents: !surroundings.peopleAt
      ? surroundings.residents
      : look.entities.flatMap(({ id, name, ...item }) => {
          const actor = state.entities.find((item) => item.objectId === id);
          return actor?.conversationMode === "interpreted" ||
            actor?.conversationMode === "cognitive"
            ? [{ id, name, ...nameReading(item) }]
            : [];
        }),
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
