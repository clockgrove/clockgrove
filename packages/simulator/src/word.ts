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

/** Who did a deed, as far as a character knows: a face, a height, or nothing. */
export interface Doer {
  readonly face?: string;
  readonly height?: Height;
  /** How sure it is of who, apart from how sure it is the deed happened; set with a face or height. */
  readonly sure?: number;
  readonly source?: BeliefSource;
  readonly teller?: string;
}

/**
 * What one character believes about one deed, with how sure it is, in basis points. `sure`,
 * `source` and `teller` are its certainty that the deed happened; `about` holds who did it with its
 * own certainty, so a sound heard surely and a face told doubtfully stay apart.
 */
export interface Belief {
  readonly turn: number;
  readonly kind: DeedKind;
  /** Where it happened; absent when it was only heard from elsewhere and not learned since. */
  readonly place?: string;
  /**
   * What the ear had of a deed heard from elsewhere: where the hearer stood, how many passages off
   * it was, and the way the sound came from (the first exit toward it).
   */
  readonly heard?: { readonly at: string; readonly distance: number; readonly way?: string };
  /** What the deed was done to, as the character could tell it; absent when its senses did not say. */
  readonly thing?: string;
  readonly owner?: string;
  readonly about: Doer;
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
  /**
   * What the character with `characterId` would call the deed's thing by its own discoveries: an
   * undiscovered one is "something". Without it, the deed's `thing`.
   */
  readonly thingAs?: (characterId: string) => string;
  /** Whether a place is lit while the turn's action is done there, to see it. */
  readonly lit: (place: string) => boolean;
  /** Whether a place is lit after the turn, when characters have moved on, to read its traces. */
  readonly litAfter: (place: string) => boolean;
  /**
   * How a forcing at `from` reaches someone at another `place`: the passages between and the first
   * exit toward it; undefined when it is not heard there.
   */
  readonly heardFrom: (
    from: string,
    place: string,
  ) => { readonly distance: number; readonly exit?: string } | undefined;
  /** Characters helping a visitor after this turn: each stays where it is until the help ends. */
  readonly kept?: ReadonlySet<string>;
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
  /** Characters helping a visitor at the last folded turn, whom no one can fetch. */
  readonly kept: ReadonlySet<string>;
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

/** How far each character with a day is into it at turn `turn`. */
export const dayPhases = (characters: readonly PrivateGameCharacter[], turn: number) =>
  characters.flatMap(({ rounds }) =>
    rounds?.length ? [turn % rounds.reduce((sum, round) => sum + round.turns, 0)] : [],
  );

/** Whether rain falls at turn `turn`: the last `lasts` turns of every `every`. */
export function raining(rain: GameRain | undefined, turn: number): boolean {
  return rain !== undefined && turn > 0 && (turn - 1) % rain.every >= rain.every - rain.lasts;
}

function trust(character: PrivateGameCharacter, other: string) {
  return character.trusts?.[other] ?? STRANGER_TRUST;
}

/**
 * The true deed each belief is about. Two beliefs are matched by it inside the fold, never by a
 * field a character could read or a model could be given.
 */
const deedOf = new WeakMap<Belief, Deed>();
const sameDeed = (left: Belief, right: Belief) => deedOf.get(left) === deedOf.get(right);

/**
 * Fold `turns` (turn 1 onward; index 0 is turn 1) into each character's mind. `characters` are
 * the pack's, in its order. A search that keeps only its latest turn folds from there: `day` is
 * the turns taken before turn 0, and `kept` where each character helping at turn 0 stands.
 */
export function foldWord(
  characters: readonly PrivateGameCharacter[],
  turns: readonly WordTurn[],
  { day = 0, kept: keptAt = new Map<string, string>() } = {},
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
    return fetch && turn >= fetch.from ? fetch.place : roundPlace(character, day + turn);
  };
  const standing = (mind: Mind, face: string) => {
    let held = mind.standings.get(face);
    if (!held) mind.standings.set(face, (held = { fear: 0, distrust: 0 }));
    return held;
  };
  // Who did it, newly known or known more surely, moves the holder's feeling toward that face:
  // a harm by what it gained in sureness, a kind deed once, when its doer's face first comes.
  const feel = (mind: Mind, kind: DeedKind, before: Doer | undefined, after: Doer) => {
    const face = after.face;
    if (!face) return;
    const first = before?.face !== face;
    const gained = first ? after.sure! : after.sure! - before.sure!;
    if (gained <= 0) return;
    const feeling = standing(mind, face);
    const harm = DEED_HARM[kind];
    if (harm === "kind") {
      if (!first) return;
      feeling.fear = Math.max(0, feeling.fear - KIND_EASE);
      feeling.distrust = Math.max(0, feeling.distrust - KIND_EASE);
      return;
    }
    const grows = Math.floor((gained * HARM_SHARE) / 3);
    feeling.distrust = Math.min(10000, feeling.distrust + grows);
    if (harm === "person") feeling.fear = Math.min(10000, feeling.fear + grows);
  };
  // A face beats a height, and a height nothing; between two of a kind the surer wins.
  const better = (held: Doer, next: Doer) =>
    next.face
      ? !held.face || next.sure! > held.sure!
      : next.height !== undefined && !held.face && (!held.height || next.sure! > held.sure!);
  const hold = (mind: Mind, deed: Deed, belief: Belief) => {
    deedOf.set(belief, deed);
    const index = mind.beliefs.findIndex((held) => sameDeed(held, belief));
    if (index < 0) {
      mind.beliefs.push(belief);
      feel(mind, belief.kind, undefined, belief.about);
      return;
    }
    const previous = mind.beliefs[index]!;
    const surer = belief.sure > previous.sure;
    const learned = previous.thing === undefined && belief.thing !== undefined;
    // The place is learned as the thing is: by sight, by its trace, or from one who knows it.
    const found = previous.place === undefined && belief.place !== undefined;
    const known = better(previous.about, belief.about);
    if (!surer && !learned && !found && !known) return;
    const target = learned ? belief : previous;
    const certainty = surer ? belief : previous;
    const place = previous.place ?? belief.place;
    const heard = previous.heard ?? (previous.place === undefined ? belief.heard : undefined);
    const merged: Belief = {
      turn: previous.turn,
      kind: previous.kind,
      ...(place !== undefined && { place }),
      ...(heard !== undefined && { heard }),
      ...(target.thing !== undefined && { thing: target.thing }),
      ...(target.owner !== undefined && { owner: target.owner }),
      about: known ? belief.about : previous.about,
      sure: certainty.sure,
      source: certainty.source,
      ...(certainty.teller !== undefined && { teller: certainty.teller }),
      since: previous.since,
    };
    deedOf.set(merged, deed);
    mind.beliefs[index] = merged;
    if (known) feel(mind, previous.kind, previous.about, belief.about);
  };
  const places = new Map<string, string>();
  const history: ReadonlyMap<string, string>[] = [];
  // A character helping a visitor stays with it until the help ends, whatever its day says.
  let kept: ReadonlySet<string> = new Set(keptAt.keys());
  for (const [id, place] of keptAt) places.set(id, place);
  const stand = (turn: number) => {
    for (const character of characters)
      if (!kept.has(character.id)) places.set(character.id, placeAt(character, turn));
    history.push(new Map(places));
  };
  stand(0);
  const forced: { deed: Deed; named: (characterId: string) => string }[] = [];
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
      const named = (characterId: string) => turn.thingAs?.(characterId) ?? deed.thing;
      if (deed.kind === "forced") forced.push({ deed, named });
      for (const character of characters) {
        const place = places.get(character.id)!;
        const mind = minds.get(character.id)!;
        const base = { turn: deed.turn, kind: deed.kind, since: at };
        const target = {
          thing: named(character.id),
          ...(deed.owner !== undefined && { owner: deed.owner }),
        };
        // Only what its senses gave it: a face, a height and what was done to in the light; in the
        // dark, a sound where it stands, which tells only that it was itself shoved; from elsewhere,
        // a sound with a distance and a way, and no room.
        const far = place === deed.place ? undefined : turn.heardFrom(deed.place, place);
        if (place === deed.place && turn.lit(place))
          hold(mind, deed, {
            ...base,
            place: deed.place,
            ...target,
            about: { face: deed.face, height: deed.height, sure: SEEN, source: "seen" },
            sure: SEEN,
            source: "seen",
          });
        else if (place === deed.place && (deed.kind === "forced" || deed.kind === "shoved"))
          hold(mind, deed, {
            ...base,
            place: deed.place,
            ...(deed.kind === "shoved" && deed.owner === character.id && target),
            about: {},
            sure: HEARD,
            source: "heard",
          });
        else if (deed.kind === "forced" && far)
          hold(mind, deed, {
            ...base,
            heard: {
              at: place,
              distance: far.distance,
              ...(far.exit !== undefined && { way: far.exit }),
            },
            about: {},
            sure: HEARD,
            source: "heard",
          });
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
    kept = turn.kept ?? new Set();
    stand(at);
    // A forced fastening stays broken where it was forced: whoever stands there in the light reads
    // it, and the latest prints there, if any, tell the height of someone who walked there.
    for (const character of characters) {
      const place = places.get(character.id)!;
      if (!turn.litAfter(place)) continue;
      const mind = minds.get(character.id)!;
      for (const { deed, named } of forced) {
        if (deed.place !== place) continue;
        const height = turn.prints(place);
        hold(mind, deed, {
          turn: deed.turn,
          kind: deed.kind,
          place: deed.place,
          thing: named(character.id),
          ...(deed.owner !== undefined && { owner: deed.owner }),
          about: height ? { height, sure: TRACE, source: "trace" } : {},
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
          const told = (sure: number) =>
            Math.floor((Math.min(sure, TOLD_CAP) * trust(listener, teller.id)) / 10000);
          const sure = told(belief.sure);
          if (!sure) continue;
          const { face, height } = belief.about;
          const about = belief.about.sure === undefined ? 0 : told(belief.about.sure);
          // Only what the teller's own belief holds: one who only heard it cannot tell the room.
          hold(to, deedOf.get(belief)!, {
            ...belief,
            about: about
              ? {
                  ...(face !== undefined && { face }),
                  ...(height !== undefined && { height }),
                  sure: about,
                  source: "told",
                  teller: teller.id,
                }
              : {},
            sure,
            source: "told",
            teller: teller.id,
            since: at,
          });
        }
      }
  });
  return { minds, places, fetched, kept, history };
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
              !word.kept.has(other.id) &&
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
      const { about } = belief;
      const how = (source: BeliefSource, teller?: string) =>
        source === "seen"
          ? "I saw it"
          : source === "heard"
            ? "I heard it"
            : source === "trace"
              ? "I found the signs"
              : `${name(teller!)} told me`;
      const doer = about.face
        ? who(about.face)
        : about.height
          ? `someone ${about.height === "ordinary" ? "of ordinary height" : about.height}`
          : "someone";
      const thing = belief.thing ?? (belief.kind === "shoved" ? "someone" : "something");
      const deed = `${verbs[belief.kind]} ${thing} (${sureness(belief.sure)})`;
      // Who did it is told apart when it came another way than the deed itself, or is held more
      // or less surely.
      if (
        about.source === undefined ||
        (about.source === belief.source &&
          about.teller === belief.teller &&
          sureness(about.sure!) === sureness(belief.sure))
      )
        return `${how(belief.source, belief.teller)}: ${doer} ${deed}.`;
      return `${how(belief.source, belief.teller)}: someone ${deed}. ${how(about.source, about.teller)}: it was ${doer} (${sureness(about.sure!)}).`;
    });
}
