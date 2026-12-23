import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { type VisitorMap, type VisitorSenses, visitorDark, visitorItem } from "@clockgrove/kernel";
import { forcingHeard, forcingWords } from "./fastenings.js";
import type {
  PrivateGameLight,
  PrivateGameLightChange,
  PrivateGamePerception,
  PrivateGamePerson,
} from "./private-game.js";

/** Whoever perceives: a visitor or a character, standing at `spaceId`; `id` is its person handle. */
export interface FeedObserver {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly id?: string;
}

/**
 * Stands in a together deed's words for the thing `objectId` names, so each observer reads it as
 * they know it, or "something".
 */
export const THING_MARK = "\uE000";

/** Another who went along with the act: a lift's partner, or a visitor given a leg up. */
export interface Alongside {
  readonly person: PrivateGamePerson;
  readonly from: string;
  readonly to: string;
  /** What they are told of it, after the actor's name; `THING_MARK` names `objectId`. */
  readonly text: string;
  readonly objectId?: string;
}

/** What one act did, by canonical ids. */
export type WitnessedDeed =
  | { readonly kind: "other" }
  /** `laden`: the mover was heavily laden, and loud with it. */
  | { readonly kind: "move"; readonly laden?: true; readonly alongside?: Alongside }
  /**
   * An ask, an answer or a letting go between people: `text` follows the actor's name for whoever
   * sees it, and `told` gives the words for a person it concerns. `THING_MARK` names `objectId`,
   * or in a told entry its own `objectId` when it has one.
   */
  | {
      readonly kind: "together";
      readonly text: string;
      readonly objectId?: string;
      readonly told?: readonly {
        readonly id: string;
        readonly text: string;
        readonly objectId?: string;
      }[];
      readonly alongside?: Alongside;
    }
  | { readonly kind: "pickup" | "drop" | "light" | "extinguish"; readonly objectId: string }
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "use"; readonly toolId: string; readonly targetId: string }
  | { readonly kind: "say"; readonly text: string }
  /** A visitor's words to a character, and the character's reply. */
  | {
      readonly kind: "talk";
      readonly topic?: string;
      readonly reply: string;
      readonly character: PrivateGamePerson;
    }
  | { readonly kind: "whisper"; readonly text: string; readonly recipient: PrivateGamePerson }
  /** `subject` names the exit ("the way north") or the thing as the actor saw it. */
  | { readonly kind: "unfasten" | "fasten" | "force"; readonly subject: string }
  | { readonly kind: "brace"; readonly objectId: string; readonly exit: string };

interface World {
  readonly state: WorldState;
  readonly senses: VisitorSenses;
}

/** One act: who did it, where they stood before and after, and the world before and after. */
export interface WitnessedAct {
  readonly person: PrivateGamePerson;
  readonly from: SpaceId;
  readonly to: SpaceId;
  readonly deed: WitnessedDeed;
  readonly before: World;
  readonly after: World;
}

export type Witnessed =
  | PrivateGamePerception
  | PrivateGameLightChange
  | { readonly kind: "heard"; readonly text: string };

/** The light at a place: a place the pack does not call dark has daylight. */
export function placeLight(
  policy: VisitorMap,
  spaceId: string,
  { state, senses }: World,
): PrivateGameLight {
  if (!policy.spaces.find((space) => space.id === spaceId)?.dark) return "daylight";
  return visitorDark(policy, spaceId, state, senses) ? "dark" : "lantern";
}

/** What `observer` perceives of `act`: what it could see or hear, then any change to its light. */
export function witness(
  policy: VisitorMap,
  observer: FeedObserver,
  act: WitnessedAct,
): Witnessed[] {
  const { person, from, to, deed, before, after } = act;
  const here = observer.spaceId;
  const was = placeLight(policy, here, before);
  const now = placeLight(policy, here, after);
  const lit = was !== "dark" || now !== "dark";
  const thing = (id: string) => {
    const item = policy.entities.find((item) => item.id === id);
    const view =
      item &&
      visitorItem(policy, { personaId: observer.personaId, senses: after.senses }, item, lit);
    if (!view) return "something";
    const { proper, article } = view as { proper?: true; article?: string };
    return proper ? view.name : `${article ?? "the"} ${view.name}`;
  };
  const who = person.name;
  const seen: Witnessed[] = [];
  const along = "alongside" in deed ? deed.alongside : undefined;
  /** Together words with the thing named as this observer knows it. */
  const fill = (text: string, id: string | undefined) =>
    id === undefined ? text : text.replaceAll(THING_MARK, thing(id));
  if (along && along.person.id === observer.id) {
    seen.push({ kind: "act", person, text: `${who} ${fill(along.text, along.objectId)}.` });
  } else if (deed.kind === "force") {
    // Forcing is loud: seen where it happens in the light, heard there in the dark and from
    // nearby places, by the first way toward it.
    const heard = forcingHeard(policy.spaces, from, here);
    if (heard?.distance === 0 && lit)
      seen.push({ kind: "act", person, text: `${who} forced ${deed.subject} open.` });
    else if (heard) seen.push({ kind: "heard", text: forcingWords(heard) });
  } else if (deed.kind === "move") {
    if (to === here && now !== "dark") seen.push({ kind: "arrived", person });
    if (from === here && was !== "dark") seen.push({ kind: "left", person });
    // A heavy load is loud: heard where the mover is not seen, and through the ways next door.
    const near = (id: string) =>
      policy.spaces.some(
        (space) =>
          (space.id === here && space.exits.some((exit) => exit.to === id)) ||
          (space.id === id && space.exits.some((exit) => exit.to === here)),
      );
    if (deed.laden) {
      const heard = (text: string) => seen.push({ kind: "heard", text });
      if (to === here && now === "dark") heard("You hear someone heavily laden come in.");
      else if (from === here && was === "dark") heard("You hear someone heavily laden leave.");
      else if (to !== here && from !== here && near(to))
        heard("You hear someone heavily laden moving nearby.");
    }
  } else if (deed.kind === "together") {
    // Words told to the person an act concerns reach them wherever they stand; others see it here.
    const addressed = deed.told?.find(({ id }) => id === observer.id);
    const text = addressed?.text ?? (from === here && to === here && lit && deed.text);
    const about = addressed?.objectId ?? deed.objectId;
    if (text) seen.push({ kind: "act", person, text: `${who} ${fill(text, about)}.` });
  } else if (from === here && to === here) {
    if (deed.kind === "say") seen.push({ kind: "speech", speaker: person, text: deed.text });
    else if (deed.kind === "talk") {
      if (deed.topic) seen.push({ kind: "speech", speaker: person, text: deed.topic });
      seen.push({ kind: "speech", speaker: deed.character, text: deed.reply });
    } else if (deed.kind === "whisper")
      seen.push(
        observer.id === deed.recipient.id
          ? { kind: "speech", speaker: person, text: deed.text, private: true }
          : { kind: "act", person, text: `${who} whispered to ${deed.recipient.name}.` },
      );
    else if (lit) {
      const text = told();
      if (text) seen.push({ kind: "act", person, text: `${who} ${text}.` });
    }
  }
  function told() {
    switch (deed.kind) {
      case "pickup":
        return `took ${thing(deed.objectId)}`;
      case "drop":
        return `dropped ${thing(deed.objectId)}`;
      case "put":
        return `put ${thing(deed.objectId)} in ${thing(deed.containerId)}`;
      case "light":
        return `lit ${thing(deed.objectId)}`;
      case "extinguish":
        return `put out ${thing(deed.objectId)}`;
      case "use":
        return `used ${thing(deed.toolId)} on ${thing(deed.targetId)}`;
      case "unfasten":
        return `opened what fastened ${deed.subject}`;
      case "fasten":
        return `fastened ${deed.subject}`;
      case "brace":
        return `set ${thing(deed.objectId)} against the way ${deed.exit}`;
      default:
        return undefined;
    }
  }
  if (along && along.person.id !== observer.id) {
    if (along.to === here && now !== "dark") seen.push({ kind: "arrived", person: along.person });
    if (along.from === here && was !== "dark") seen.push({ kind: "left", person: along.person });
  }
  if (was !== now)
    seen.push({
      kind: "light",
      light: now,
      text: now === "dark" ? "It is dark here now." : "Light reaches you now.",
    });
  return seen;
}
