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

/** What one act did, by canonical ids. */
export type WitnessedDeed =
  | { readonly kind: "other" }
  /** `laden`: the mover was heavily laden, and loud with it. */
  | { readonly kind: "move"; readonly laden?: true }
  | { readonly kind: "pickup" | "drop" | "light" | "extinguish"; readonly objectId: string }
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "use"; readonly toolId: string; readonly targetId: string }
  | { readonly kind: "give"; readonly objectId: string; readonly recipient: PrivateGamePerson }
  | { readonly kind: "say"; readonly text: string }
  /** A visitor's words to a character, and the character's reply. */
  | {
      readonly kind: "talk";
      readonly topic?: string;
      readonly reply: string;
      readonly character: PrivateGamePerson;
      /** The character warned the others there about the visitor. */
      readonly warned?: true;
    }
  /** A shove of a character, or asking one to keep quiet. */
  | { readonly kind: "shove" | "hush"; readonly character: PrivateGamePerson }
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
  if (deed.kind === "force") {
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
  } else if (from === here && to === here) {
    if (deed.kind === "say") seen.push({ kind: "speech", speaker: person, text: deed.text });
    else if (deed.kind === "talk") {
      if (deed.topic) seen.push({ kind: "speech", speaker: person, text: deed.topic });
      seen.push({ kind: "speech", speaker: deed.character, text: deed.reply });
      if (deed.warned)
        seen.push({
          kind: "act",
          person: deed.character,
          text: `${deed.character.name} warns you about ${who}.`,
        });
    } else if (deed.kind === "shove" && !lit)
      seen.push({ kind: "heard", text: "Someone stumbles with a cry right here." });
    else if (deed.kind === "whisper")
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
      case "give":
        return observer.id === deed.recipient.id
          ? `gave you ${thing(deed.objectId)}`
          : `gave ${thing(deed.objectId)} to ${deed.recipient.name}`;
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
      case "shove":
        return `shoved ${deed.character.name}`;
      case "hush":
        return `spoke quietly to ${deed.character.name}`;
      default:
        return undefined;
    }
  }
  if (was !== now)
    seen.push({
      kind: "light",
      light: now,
      text: now === "dark" ? "It is dark here now." : "Light reaches you now.",
    });
  return seen;
}
