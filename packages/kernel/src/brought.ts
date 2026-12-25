import { type BringingPolicy, decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { sha256Hex, type WorldState } from "@clockgrove/domain";
import type { VisitorMap } from "./visitor/map.js";

/**
 * The archetypes of a thing a player brought into the world, a photo or a recording the media desk
 * passed. The engine, not the pack, owns them: a brought thing exists in any world whose bringing
 * rules allow it, and can be carried anywhere the world's mobility rules allow.
 */
export const BROUGHT_ARCHETYPES = {
  photo: "clockgrove.brought-photo@1",
  sound: "clockgrove.brought-sound@1",
} as const;

export function isBroughtArchetype(archetypeId: string): boolean {
  return archetypeId === BROUGHT_ARCHETYPES.photo || archetypeId === BROUGHT_ARCHETYPES.sound;
}

export type BroughtKind = "photo" | "sound";

/** One desk item makes at most one thing; its id doesn't spell out the media id. */
export function broughtObjectId(item: string): ObjectId {
  const digest = sha256Hex(new TextEncoder().encode(item)).slice(0, 32);
  return decodeOpaqueId(`brought.${digest}`, "ObjectId");
}

/** Whether an ID is one `broughtObjectId` gives. */
export const isBroughtObjectId = (objectId: string) => /^brought\.[0-9a-f]{32}$/u.test(objectId);

/**
 * The state without the thing, whatever names it included: what it held takes its place, loose or in
 * the same container, and assets bound to it and its authored relationships go with it.
 */
export function withoutThing(state: WorldState, objectId: ObjectId): WorldState {
  const holder = state.entities.find((entity) => entity.objectId === objectId)?.containment
    ?.containerId;
  const entities = state.entities
    .filter((entity) => entity.objectId !== objectId)
    .map((entity) => {
      if (entity.containment?.containerId !== objectId) return entity;
      const { containerId: _gone, ...rest } = entity.containment;
      return {
        ...entity,
        containment: { ...rest, ...(holder !== undefined && { containerId: holder }) },
      };
    });
  return {
    ...state,
    entities,
    ...(state.assetBindings && {
      assetBindings: state.assetBindings.filter(({ subjectId }) => subjectId !== objectId),
    }),
    ...(state.structuralRelationships && {
      structuralRelationships: state.structuralRelationships.filter(
        ({ fromId, toId }) => fromId !== objectId && toId !== objectId,
      ),
    }),
  };
}

/** The rule that takes a kind, if the world takes it at all. */
export function bringingRule(bringing: BringingPolicy | undefined, kind: BroughtKind) {
  if (!bringing || bringing.level === "off") return;
  return kind === "photo" ? bringing.photograph : bringing.recording;
}

/** What the rules say the file becomes ("a print"). */
function becomes(bringing: BringingPolicy | undefined, kind: BroughtKind): string {
  return (
    bringingRule(bringing, kind)?.becomes ?? (kind === "photo" ? "a photograph" : "a recording")
  );
}

/** Whether seeing a brought thing takes light, as the bringing rules say. */
export function broughtNeedsLight(
  bringing: BringingPolicy | undefined,
  kind: BroughtKind,
): boolean {
  return kind === "photo" && (bringing?.photograph?.needsLight ?? true);
}

// The room a perception's description has for words, as the pack's own found media are held to.
const WORDS_LIMIT = 4000;

/** A brought thing's words as a perceiver gets them: cut to what one perception can carry. */
export function perceivedWords(words: string): string {
  return words.length <= WORDS_LIMIT
    ? words
    : `${words.slice(0, WORDS_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A brought thing as the visitor map names it, so a visitor sees, carries, hides, puts down, gives
 * and plays or views it as they do any other thing.
 */
export function broughtItem(
  bringing: BringingPolicy | undefined,
  thing: {
    readonly objectId: ObjectId;
    readonly mediaId: string;
    readonly mediaKind: BroughtKind;
  },
): VisitorMap["entities"][number] {
  const thingIs = becomes(bringing, thing.mediaKind);
  return {
    id: thing.objectId,
    // Its name drops the article: "a print" is named "Print".
    name: capital(thingIs.replace(/^(?:a|an|the) /iu, "")),
    description: `${capital(thingIs)} a visitor brought into the world.`,
    // Played or viewed like found media, by the rules of its kind; the words stay behind.
    media: {
      kind: thing.mediaKind === "photo" ? "photograph" : "recording",
      mediaId: thing.mediaId,
      needsLight: broughtNeedsLight(bringing, thing.mediaKind),
      ...(thing.mediaKind === "sound" &&
        bringing?.recording?.needsPlayer && { needsPlayer: true as const }),
    },
  };
}
