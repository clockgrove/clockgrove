import type { GameRain, PrivateGameCharacter } from "@clockgrove/world-pack-sdk";

/**
 * Word of deeds: what each character of an ordinary game believes about what visitors did, folded
 * from the game's turns on demand. Nothing here is stored, and nothing is kept game-wide: every
 * belief, fear and distrust is one character's own.
 */

export type Height = "short" | "ordinary" | "tall";

/** `took` and `forced` are against property, `shoved` against a person, `returned` is kind. */
export type DeedKind = "took" | "forced" | "shoved" | "returned";
export const DEED_HARM: Readonly<Record<DeedKind, "property" | "person" | "kind">> = {
  took: "property",
  forced: "property",
  shoved: "person",
  returned: "kind",
};

/** One deed, as it truly happened: only the fold reads `face`, never a character directly. */
export interface Deed {
  readonly turn: number;
  readonly kind: DeedKind;
  readonly place: string;
  /** The doer's person handle, which a character that sees them knows them by. */
  readonly face: string;
  readonly height: Height;
  /** What the deed was done to, as told: "the Lamp", "the way north", "Ada". */
  readonly thing: string;
  /** The character whose thing or person it was. */
  readonly owner?: string;
}

export type BeliefSource = "seen" | "heard" | "told" | "trace";

/** What one character believes about one deed, with how sure it is, in basis points. */
export interface Belief {
  readonly turn: number;
  readonly kind: DeedKind;
  readonly place: string;
  readonly thing: string;
  readonly owner?: string;
  /** What its senses, or its teller, gave it of the doer: a face, a height, or nothing. */
  readonly about: { readonly face?: string; readonly height?: Height };
  readonly sure: number;
  readonly source: BeliefSource;
  readonly teller?: string;
  /** The turn the character came to hold it. */
  readonly since: number;
}

/** One character's fear and distrust of the person with one face, in basis points. */
export interface Standing {
  readonly face: string;
  readonly fear: number;
  readonly distrust: number;
}

export type WordAct = "forgive" | "refuse" | "fetch" | "guard" | "warn" | "question";
/** The order the rules take an offered act in when no model chooses. */
export const WORD_ACTS: readonly WordAct[] = [
  "forgive",
  "refuse",
  "fetch",
  "guard",
  "warn",
  "question",
];

// Decision: sureness follows the kernel's belief policy (testimony 7500, below what was seen) and
// its relationship policy (5000 stranger trust), so the two layers agree on what told is worth.
export const SEEN = 9000;
export const HEARD = 9000;
export const TRACE = 6000;
export const TOLD_CAP = 7500;
export const STRANGER_TRUST = 5000;
/** A character tells only those it trusts at least this much. */
export const TELL_TRUST = 5000;
/**
 * Decision: two thirds of a harm's sureness, so one deed seen (6000) refuses, and one told by a
 * trusted teller (at most 5000) questions until time eases it.
 */
const HARM_SHARE = 2;
/** Decision: fear and distrust ease by this much a turn; 50 turns undo one sure deed. */
export const EASE_PER_TURN = 100;
/** Decision: one good turn known undoes half of one sure harm. */
export const KIND_EASE = 2500;
/** At this fear or distrust a character refuses, warns or fetches someone. */
export const ACT_AT = 5000;

/** What the private game tells the fold about one turn. */
export interface WordTurn {
  /** The deed this turn's action was, if any. */
  readonly deed?: Deed;
  /** Whether a place is lit for this turn. */
  readonly lit: (place: string) => boolean;
  /** Whether a forcing at `from` is heard at `place`. */
  readonly heardFrom: (from: string, place: string) => boolean;
  /** The height of the latest prints lying at `place` after this turn, if any. */
  readonly prints: (place: string) => Height | undefined;
  /** A visitor asked a character not to tell. */
  readonly hush?: { readonly face: string; readonly characterId: string };
  /** A character took an act on a visitor in talk. */
  readonly act?: {
    readonly face: string;
    readonly characterId: string;
    readonly act: WordAct;
    readonly fetched?: string;
  };
}

/** One character's mind after the fold. */
export interface Mind {
  readonly beliefs: Belief[];
  readonly standings: Map<string, { fear: number; distrust: number }>;
  readonly hushed: Set<string>;
  readonly guarding: boolean;
}

export interface WordState {
  readonly minds: ReadonlyMap<string, Mind>;
  /** Where each character stands at the last folded turn. */
  readonly places: ReadonlyMap<string, string>;
  /** Characters fetched, standing at the given place from the given turn on. */
  readonly fetched: ReadonlyMap<string, { readonly place: string; readonly from: number }>;
  /** Where each character stood at each turn, from turn 0. */
  readonly history: readonly ReadonlyMap<string, string>[];
}

/** Where `character` keeps itself at turn `turn` of its day, before anyone fetches it. */
export function roundPlace(character: PrivateGameCharacter, turn: number): string {
  const rounds = character.rounds;
  if (!rounds?.length) return character.placeId;
  const day = rounds.reduce((sum, round) => sum + round.turns, 0);
  let at = turn % day;
  for (const round of rounds) {
    if (at < round.turns) return round.placeId;
    at -= round.turns;
  }
  return character.placeId;
}

/** Whether rain falls at turn `turn`: the last `lasts` turns of every `every`. */
export function raining(rain: GameRain | undefined, turn: number): boolean {
  return rain !== undefined && turn > 0 && (turn - 1) % rain.every >= rain.every - rain.lasts;
}

function trust(character: PrivateGameCharacter, other: string) {
  return character.trusts?.[other] ?? STRANGER_TRUST;
}

const sameDeed = (left: Belief, right: { turn: number }) => left.turn === right.turn;

/**
 * Fold `turns` (turn 1 onward; index 0 is turn 1) into each character's mind. `characters` are
 * the pack's, in its order.
 */
export function foldWord(
  characters: readonly PrivateGameCharacter[],
  turns: readonly WordTurn[],
): WordState {
  const minds = new Map<string, Mind>(
    characters.map(({ id }) => [
      id,
      { beliefs: [], standings: new Map(), hushed: new Set(), guarding: false },
    ]),
  );
  const fetched = new Map<string, { place: string; from: number }>();
  const placeAt = (character: PrivateGameCharacter, turn: number) => {
    const fetch = fetched.get(character.id);
    return fetch && turn >= fetch.from ? fetch.place : roundPlace(character, turn);
  };
  const standing = (mind: Mind, face: string) => {
    let held = mind.standings.get(face);
    if (!held) mind.standings.set(face, (held = { fear: 0, distrust: 0 }));
    return held;
  };
  // A belief newly held, held more surely or with more of the doer, moves the holder's feeling
  // toward a face it knows.
  const hold = (mind: Mind, belief: Belief) => {
    const index = mind.beliefs.findIndex((held) => sameDeed(held, belief));
    const previous = index < 0 ? undefined : mind.beliefs[index]!;
    const about = previous?.about.face
      ? previous.about
      : belief.about.face
        ? belief.about
        : { ...previous?.about, ...belief.about };
    if (
      previous &&
      previous.sure >= belief.sure &&
      about.face === previous.about.face &&
      about.height === previous.about.height
    )
      return;
    const kept =
      previous && previous.sure >= belief.sure ? { ...previous, about } : { ...belief, about };
    if (previous) mind.beliefs[index] = kept;
    else mind.beliefs.push(kept);
    const face = kept.about.face;
    if (!face) return;
    const gained = previous?.about.face === face ? kept.sure - previous.sure : kept.sure;
    if (gained <= 0) return;
    const feeling = standing(mind, face);
    const harm = DEED_HARM[kept.kind];
    if (harm === "kind") {
      feeling.fear = Math.max(0, feeling.fear - KIND_EASE);
      feeling.distrust = Math.max(0, feeling.distrust - KIND_EASE);
      return;
    }
    const grows = Math.floor((gained * HARM_SHARE) / 3);
    feeling.distrust = Math.min(10000, feeling.distrust + grows);
    if (harm === "person") feeling.fear = Math.min(10000, feeling.fear + grows);
  };
  const places = new Map<string, string>();
  const history: ReadonlyMap<string, string>[] = [];
  const stand = (turn: number) => {
    for (const character of characters) places.set(character.id, placeAt(character, turn));
    history.push(new Map(places));
  };
  stand(0);
  const forced: Deed[] = [];
  turns.forEach((turn, index) => {
    const at = index + 1;
    for (const mind of minds.values())
      for (const feeling of mind.standings.values()) {
        feeling.fear = Math.max(0, feeling.fear - EASE_PER_TURN);
        feeling.distrust = Math.max(0, feeling.distrust - EASE_PER_TURN);
      }
    // A deed is witnessed where each character stood when the visitor acted.
    // A thing put back counts only where its owner stands to see it come back.
    const deed =
      turn.deed?.kind === "returned" && places.get(turn.deed.owner!) !== turn.deed.place
        ? undefined
        : turn.deed;
    if (deed) {
      if (deed.kind === "forced") forced.push(deed);
      for (const character of characters) {
        const place = places.get(character.id)!;
        const mind = minds.get(character.id)!;
        const base = {
          turn: deed.turn,
          kind: deed.kind,
          place: deed.place,
          thing: deed.thing,
          ...(deed.owner !== undefined && { owner: deed.owner }),
          since: at,
        };
        // Only what its senses gave it: a face and a height in the light, a sound in the dark.
        if (place === deed.place && turn.lit(place))
          hold(mind, {
            ...base,
            about: { face: deed.face, height: deed.height },
            sure: SEEN,
            source: "seen",
          });
        else if (
          (place === deed.place && (deed.kind === "forced" || deed.kind === "shoved")) ||
          (deed.kind === "forced" && turn.heardFrom(deed.place, place))
        )
          hold(mind, { ...base, about: {}, sure: HEARD, source: "heard" });
      }
    }
    if (turn.hush) {
      const mind = minds.get(turn.hush.characterId);
      if (mind && hushAgreed(mind, turn.hush.characterId, turn.hush.face))
        mind.hushed.add(turn.hush.face);
    }
    if (turn.act) {
      const { characterId, face, act } = turn.act;
      const mind = minds.get(characterId)!;
      if (act === "forgive") mind.standings.set(face, { fear: 0, distrust: 0 });
      if (act === "guard") (mind as { guarding: boolean }).guarding = true;
      if (act === "fetch" && turn.act.fetched)
        fetched.set(turn.act.fetched, { place: places.get(characterId)!, from: at });
    }
    // Then each goes on with its day.
    stand(at);
    // A forced fastening stays broken where it was forced: whoever stands there in the light reads
    // it, and the latest prints there, if any, tell the height of someone who walked there.
    for (const character of characters) {
      const place = places.get(character.id)!;
      if (!turn.lit(place)) continue;
      const mind = minds.get(character.id)!;
      for (const deed of forced) {
        if (deed.place !== place) continue;
        const height = turn.prints(place);
        const held = mind.beliefs.find((belief) => sameDeed(belief, deed));
        if (held && (held.about.face || held.about.height || !height)) continue;
        hold(mind, {
          turn: deed.turn,
          kind: deed.kind,
          place: deed.place,
          thing: deed.thing,
          ...(deed.owner !== undefined && { owner: deed.owner }),
          about: height ? { height } : {},
          sure: TRACE,
          source: "trace",
          since: at,
        });
      }
    }
    // Characters who stand together meet: each tells those it trusts what they hold less surely,
    // weighted by the listener's trust in it and never as sure as seeing it.
    for (const teller of characters)
      for (const listener of characters) {
        if (teller === listener || places.get(teller.id) !== places.get(listener.id)) continue;
        if (trust(teller, listener.id) < TELL_TRUST) continue;
        const from = minds.get(teller.id)!;
        const to = minds.get(listener.id)!;
        for (const belief of [...from.beliefs]) {
          if (belief.since > at || (belief.about.face && from.hushed.has(belief.about.face)))
            continue;
          const sure = Math.floor(
            (Math.min(belief.sure, TOLD_CAP) * trust(listener, teller.id)) / 10000,
          );
          if (!sure) continue;
          hold(to, { ...belief, sure, source: "told", teller: teller.id, since: at });
        }
      }
  });
  return { minds, places, fetched, history };
}

/** A character keeps quiet about a visitor unless it believes that visitor wronged it. */
export function hushAgreed(mind: Mind, characterId: string, face: string): boolean {
  return !mind.beliefs.some(
    (belief) =>
      belief.about.face === face &&
      belief.owner === characterId &&
      DEED_HARM[belief.kind] !== "kind",
  );
}

/** What the rules let `character` do about the visitor with `face` and `height` before it. */
export function offeredActs(
  characters: readonly PrivateGameCharacter[],
  word: WordState,
  character: PrivateGameCharacter,
  visitor: { readonly face: string; readonly height: Height; readonly othersHere: boolean },
  lit: boolean,
): { readonly acts: WordAct[]; readonly fetch?: string } {
  // A face it cannot see is no one it knows.
  if (!lit) return { acts: [] };
  const mind = word.minds.get(character.id)!;
  const feeling = mind.standings.get(visitor.face) ?? { fear: 0, distrust: 0 };
  const harms = mind.beliefs.filter((belief) => DEED_HARM[belief.kind] !== "kind");
  const acts = new Set<WordAct>();
  const sore = feeling.distrust > 0 || feeling.fear > 0;
  if (
    sore &&
    mind.beliefs.some(
      (belief) => belief.about.face === visitor.face && DEED_HARM[belief.kind] === "kind",
    )
  )
    acts.add("forgive");
  if (feeling.distrust >= ACT_AT) acts.add("refuse");
  const here = word.places.get(character.id);
  const fetch =
    feeling.fear >= ACT_AT
      ? characters
          .filter(
            (other) =>
              other.id !== character.id &&
              word.places.get(other.id) !== here &&
              trust(character, other.id) >= TELL_TRUST,
          )
          .sort((a, b) => trust(character, b.id) - trust(character, a.id))[0]?.id
      : undefined;
  if (fetch) acts.add("fetch");
  if (
    !mind.guarding &&
    harms.some((belief) => belief.owner === character.id && DEED_HARM[belief.kind] === "property")
  )
    acts.add("guard");
  if (feeling.distrust >= ACT_AT && visitor.othersHere) acts.add("warn");
  if (
    (feeling.distrust > 0 && feeling.distrust < ACT_AT) ||
    harms.some(
      (belief) =>
        belief.about.face === undefined &&
        belief.about.height === visitor.height &&
        !mind.beliefs.some((held) => held.about.face === visitor.face && sameDeed(held, belief)),
    )
  )
    acts.add("question");
  return { acts: WORD_ACTS.filter((act) => acts.has(act)), ...(fetch && { fetch }) };
}

const sureness = (sure: number) =>
  sure >= 8000 ? "I am sure" : sure >= 5000 ? "I am fairly sure" : "I am not sure";

const verbs: Readonly<Record<DeedKind, string>> = {
  took: "took",
  forced: "forced",
  shoved: "shoved",
  returned: "brought back",
};

/**
 * A character's beliefs as it could tell them, oldest first. `who` names a face as the character
 * knows it; `name` names another character.
 */
export function beliefLines(
  mind: Mind,
  who: (face: string) => string,
  name: (characterId: string) => string,
): string[] {
  return [...mind.beliefs]
    .sort((a, b) => a.turn - b.turn)
    .map((belief) => {
      const doer = belief.about.face
        ? who(belief.about.face)
        : belief.about.height
          ? `someone ${belief.about.height === "ordinary" ? "of ordinary height" : belief.about.height}`
          : "someone";
      const how =
        belief.source === "seen"
          ? "I saw it"
          : belief.source === "heard"
            ? "I heard it"
            : belief.source === "trace"
              ? "I found the signs"
              : `${name(belief.teller!)} told me`;
      return `${how}: ${doer} ${verbs[belief.kind]} ${belief.thing} (${sureness(belief.sure)}).`;
    });
}
