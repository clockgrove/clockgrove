// package-export: *

import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  type Holder,
  type PersonEventData,
  personIn,
  sameHolder,
  samePerson,
  sha256Hex,
  standsIn,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { isAsh } from "./ash.js";
import { visitorBodySenses } from "./body-senses.js";
import { ownStart } from "./game-starts.js";
import { characterSeat } from "./game-turns.js";
import {
  bodyKind,
  type CarryingMap,
  VISITOR_BODY_KIND,
  visitorFact,
  visitorFactRecord,
} from "./loads.js";
import { playerProfile } from "./player-profile.js";
import { visitorItemById } from "./things.js";

/** What people here can know and how work tires them ([people](../../../domain/docs/people.md)). */
type PeopleMap = Pick<
  CarryingMap,
  "knowHow" | "bodies" | "tiredness" | "gameActor" | "bodySenses" | "facts"
>;

type People = Pick<WorldState, "entities" | "visitors" | "games">;

// Lessons belong to the persona. A game's secrets belong to one authenticated player.
function knowledge({ gameActor }: PeopleMap, state: People, person: Holder) {
  const known = personIn(state, person)?.knowHow ?? [];
  if (
    !gameActor ||
    (person.kind === "character") !== samePerson(gameActor, characterSeat(gameActor.personaId)) ||
    gameActor.personaId !== (person.kind === "persona" ? person.personaId : person.objectId) ||
    !state.games
  )
    return known;
  return known.concat(
    state.games.open.flatMap((game) =>
      game.players.some((p) => p.status === "playing" && samePerson(p, gameActor))
        ? (ownStart(game, gameActor)?.knowHow ?? [])
        : [],
    ),
  );
}

const refuse = <Code extends string>(code: Code, reason: string) =>
  ({ ok: false, code, reason }) as const;

/** Common literacy and a lesson held by this person are independent ways to read a script. */
function readsWriting(policy: PeopleMap, state: People, person: Holder, objectId: ObjectId) {
  const script = visitorFact(policy, objectId, "script");
  if (script === undefined) return true;
  const reader =
    person.kind === "character" && state.entities.find((e) => e.objectId === person.objectId);
  const reads = visitorFact(policy, reader ? bodyKind(reader) : VISITOR_BODY_KIND, "reads");
  if (Array.isArray(reads) && reads.includes(script)) return true;
  const known = knowledge(policy, state, person);
  return (
    policy.knowHow?.some((skill) => skill.readsScript === script && known.includes(skill.id)) ??
    false
  );
}

function message(policy: PeopleMap, objectId: string) {
  const record = visitorFactRecord(policy, objectId, "writing");
  return !record?.secret && typeof record?.value === "string" ? record.value : undefined;
}

/** The words and the notice are mutually exclusive, for examination and the read act alike. */
function writingFor(policy: PeopleMap, state: People, person: Holder, objectId: ObjectId) {
  const words = message(policy, objectId);
  if (words === undefined) return;
  return readsWriting(policy, state, person, objectId)
    ? { words }
    : { notice: "There is writing here you cannot read." };
}

// As with the fact index, reuse the installed pack's immutable lists across offers and acts.
const indexed = new WeakMap<
  NonNullable<PeopleMap["facts"]>,
  {
    declared: PeopleMap["knowHow"];
    skills: readonly Skill[];
  }
>();
const empty: readonly Skill[] = [];

/** Each scripted inscription is a lesson even when the pack gives it no explicit name. */
function skillsOf(policy: PeopleMap): readonly Skill[] {
  const { facts, knowHow } = policy;
  if (!facts) return knowHow ?? empty;
  const cached = indexed.get(facts);
  if (cached && cached.declared === knowHow) return cached.skills;
  const skills = [...(knowHow ?? [])];
  const named = new Set(skills.map((skill) => skill.writingIn));
  const taken = new Set(skills.map((skill) => skill.id));
  for (const { subject, fact } of facts) {
    if (
      fact !== "script" ||
      named.has(subject) ||
      visitorFact(policy, subject, fact) === undefined ||
      message(policy, subject) === undefined
    )
      continue;
    // The lesson id must reveal neither the private object id nor the words.
    const base = "writing-" + sha256Hex(canonicalBytes(subject));
    let id = base;
    for (let n = 1; taken.has(id); n++) id = base + "-" + n;
    taken.add(id);
    named.add(subject);
    skills.push({ id, name: "a written message", opens: [], writingIn: subject });
  }
  indexed.set(facts, { declared: knowHow, skills });
  return skills;
}

export function hasLessons(policy: PeopleMap) {
  return skillsOf(policy).length > 0;
}

export function hasReadingLessons(policy: PeopleMap) {
  return skillsOf(policy).some(
    ({ readIn, writingIn }) => readIn?.length || writingIn !== undefined,
  );
}

/** What someone knows, by name, in the pack's order. */
export function knownTo(policy: PeopleMap, state: People, person: Holder) {
  const known = knowledge(policy, state, person);
  const lessons = personIn(state, person)?.lessons;
  return skillsOf(policy).flatMap(({ id, name, writingIn }) => {
    const source = lessons?.find((one) => one.id === id)?.source;
    if (!known.includes(id)) return [];
    const writing =
      writingIn && (source === "read" || source === "told") && message(policy, writingIn);
    return [{ id, name, ...(source && { source }), ...(writing && { writing }) }];
  });
}

/** Why someone may not use a thing so: the pack says it takes know-how, and they lack it. */
export function knowHowDenial(
  policy: PeopleMap,
  state: People,
  person: Holder,
  use: string,
  targetId: string,
) {
  const known = knowledge(policy, state, person);
  // It takes every kind that opens it.
  const lacking = (policy.knowHow ?? []).find(
    ({ id, opens }) =>
      !known.includes(id) && opens.some((one) => one.use === use && one.targetId === targetId),
  );
  return lacking && refuse("know-how", `That takes know-how you lack: ${lacking.name}.`);
}

type Learned = Extract<PersonEventData, { type: "person.learned" }>;

type Skill = NonNullable<PeopleMap["knowHow"]>[number];

/** What a use someone just did taught them, when it is what works something out. */
export function workedOut(
  policy: PeopleMap,
  state: People,
  person: Holder,
  use: string,
  targetId: string,
): readonly Learned[] {
  const known = knowledge(policy, state, person);
  return (policy.knowHow ?? [])
    .filter(
      ({ id, workedOutBy }) =>
        workedOutBy &&
        "use" in workedOutBy &&
        workedOutBy.use === use &&
        workedOutBy.targetId === targetId &&
        !known.includes(id),
    )
    .map((skill) => discovery(person, skill));
}

function discovery(person: Holder, skill: Skill): Learned {
  return {
    type: "person.learned",
    payload: {
      person,
      knowHow: skill.id,
      by: { kind: "worked-out" },
      source: "worked-out",
    },
  };
}

/** The accepted act after any direct lesson, so reading wins over practice. */
export function practised(
  policy: PeopleMap,
  state: People,
  person: Holder,
  kinds: readonly string[],
  heard: readonly { kind: string; soundId: string }[] = [],
): readonly Learned[] {
  const known = knowledge(policy, state, person);
  return (policy.knowHow ?? [])
    .filter(
      ({ id, workedOutBy }) =>
        workedOutBy &&
        (("act" in workedOutBy && kinds.includes(workedOutBy.act)) ||
          ("soundId" in workedOutBy &&
            heard.some(
              (change) =>
                change.kind === workedOutBy.kind && change.soundId === workedOutBy.soundId,
            ))) &&
        !known.includes(id),
    )
    .map((skill) => discovery(person, skill));
}

/**
 * The one act of teaching: whoever knows something tells someone in the room, a visitor or a
 * character alike. The refusals are worded for the teacher.
 */
export function decideTeaching(
  policy: PeopleMap,
  state: People,
  /** Who teaches, and the room they do it in: of two visitors with one persona, the one who acts. */
  {
    person: teacher,
    spaceId,
    canShow,
  }: { readonly person: Holder; readonly spaceId: string; readonly canShow?: () => boolean },
  knowHow: string,
  learner: Holder,
  /** What the teacher calls the learner, as a sentence begins with it. */
  who = "That person",
) {
  const from = personIn(state, teacher);
  const to = personIn(state, learner);
  if (from === undefined || to === undefined || !standsIn(state, learner, spaceId))
    return refuse("not-present", `${who} is not here.`);
  if (sameHolder(teacher, learner)) return refuse("same-person", "Choose someone else to teach.");
  const skill = skillsOf(policy).find(({ id }) => id === knowHow);
  if (!skill || !knowledge(policy, state, teacher).includes(knowHow))
    return refuse("not-known", "You do not know how to do that.");
  if (to.knowHow?.includes(knowHow)) return refuse("already-known", "They already know that.");
  if (skill.teaching === "shown" && !canShow?.())
    return refuse("too-dark", "It is too dark to show how.");
  const event: Learned = {
    type: "person.learned",
    payload: {
      person: learner,
      knowHow,
      by: { kind: "taught", teacher },
      source: skill.teaching ?? "told",
    },
  };
  return { ok: true, name: skill.name, events: [event] } as const;
}

/** Reading a thing at hand for what it teaches. Nothing in it that is new is an answer, not an act. */
export function decideReading(
  policy: PeopleMap & Partial<Pick<CarryingMap, "entities">>,
  state: People & Pick<WorldState, "elements">,
  person: Holder,
  objectId: ObjectId,
) {
  if (
    isAsh(state, objectId) ||
    !visitorBodySenses(policy).includes("sight") ||
    visitorFactRecord(policy, objectId, "writing")?.secret
  )
    return refuse("nothing-to-learn", "There is nothing to learn from that.");
  const writing = writingFor(policy, state, person, objectId);
  if (writing?.notice) return refuse("know-how", writing.notice);
  const kinds = skillsOf(policy).filter(
    ({ readIn, writingIn }) =>
      readIn?.includes(objectId) || (writingIn === objectId && writing?.words !== undefined),
  );
  if (kinds.length === 0) return refuse("nothing-to-learn", "There is nothing to learn from that.");
  const single =
    policy.entities && visitorItemById({ entities: policy.entities }, objectId)?.oneLessonPerRead;
  const learned = newlyRead(policy, state, person, objectId, kinds, single);
  if (!learned.events.length) return refuse("already-known", "You already know what it says.");
  return { ok: true, ...learned } as const;
}

/** Examining remembers only the words seen, never other skills taught by studying the thing. */
export function examinedWriting(
  policy: PeopleMap,
  state: People,
  person: Holder,
  objectId: ObjectId,
): { readonly words?: string; readonly notice?: string; readonly learned: readonly Learned[] } {
  const writing = writingFor(policy, state, person, objectId);
  if (!writing?.words) return { ...writing, learned: [] };
  const kinds = skillsOf(policy).filter((skill) => skill.writingIn === objectId);
  return { ...writing, learned: newlyRead(policy, state, person, objectId, kinds).events };
}

function newlyRead(
  policy: PeopleMap,
  state: People,
  person: Holder,
  objectId: ObjectId,
  kinds: readonly Skill[],
  single = false,
) {
  const known = knowledge(policy, state, person);
  const unknown = kinds.filter(({ id }) => !known.includes(id));
  const learned = single ? unknown.slice(0, 1) : unknown;
  return {
    learned: learned.map(({ id, name }) => ({ id, name })),
    events: learned.map(
      (skill): Learned => ({
        type: "person.learned",
        payload: {
          person,
          knowHow: skill.id,
          by: { kind: "read", objectId },
          source: "read",
        },
      }),
    ),
  } as const;
}

/** Resolve each participant separately, including other bearers and resting voters. */
export function playerTiredness(
  policy: Pick<CarryingMap, "bodies" | "tiredness">,
  state: Pick<WorldState, "games">,
  person: Holder,
) {
  const own =
    person.kind === "persona" ? playerProfile(policy, state, person)?.tiredness : undefined;
  return own === false ? undefined : (own ?? policy.tiredness);
}

/** How tired someone is now, from 0 to the pack's `limit`, in acts of work not yet rested from. */
export function tirednessOf(
  policy: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
): number {
  const tiredness = playerTiredness(policy, state, person);
  const until = personIn(state, person)?.tiredUntil ?? 0n;
  if (tiredness === undefined || until <= state.simulationTime) return 0;
  const rest = BigInt(tiredness.restMs);
  return Number((until - state.simulationTime + rest - 1n) / rest);
}

/** Why someone can do no work now: one more act would leave them past the pack's limit. */
export function tiredDenial(
  policy: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
) {
  const tiredness = playerTiredness(policy, state, person);
  return tiredness && tirednessOf(policy, state, person) >= tiredness.limit
    ? refuse("tired", "You are too tired for that work. Rest a while first.")
    : undefined;
}

/** What one act of work does to whoever does it: the time by which they will be rested moves on. */
export function workDone(
  policy: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
): readonly Extract<PersonEventData, { type: "person.worked" }>[] {
  const tiredness = playerTiredness(policy, state, person);
  if (tiredness === undefined) return [];
  const now = state.simulationTime;
  const until = personIn(state, person)?.tiredUntil ?? now;
  const from = until > now ? until : now;
  return [
    {
      type: "person.worked",
      payload: { person, until: (from + BigInt(tiredness.restMs)) as SimTimeMs },
    },
  ];
}

/** Shorten outstanding work without rounding away partial rest or banking credit. */
export function rested(
  policy: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
  relief: "warm" | "food",
): readonly Extract<PersonEventData, { type: "person.worked" }>[] {
  const tiredness = playerTiredness(policy, state, person);
  const now = state.simulationTime;
  const before = personIn(state, person)?.tiredUntil;
  if (!tiredness || !before || before <= now || (relief === "food" && !tiredness.easeOnEat))
    return [];
  const reduced = relief === "warm" ? now : before - BigInt(tiredness.restMs);
  return [
    {
      type: "person.worked",
      payload: { person, until: (reduced > now ? reduced : now) as SimTimeMs, relief },
    },
  ];
}
