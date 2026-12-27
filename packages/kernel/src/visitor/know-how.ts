// package-export: *

import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  type Holder,
  type PersonEventData,
  personIn,
  sameHolder,
  samePerson,
  standsIn,
  type WorldState,
} from "@clockgrove/domain";
import { visitorBodySenses } from "./body-senses.js";
import { ownStart } from "./game-starts.js";
import { type CarryingMap, VISITOR_BODY_KIND, visitorFact, visitorFactRecord } from "./loads.js";

/** What people here can know and how work tires them ([people](../../../domain/docs/people.md)). */
type PeopleMap = Pick<CarryingMap, "knowHow" | "tiredness" | "gameActor" | "bodySenses" | "facts">;

type People = Pick<WorldState, "entities" | "visitors" | "games">;

// Lessons belong to the persona. A game's secrets belong to one authenticated player.
function knowledge({ gameActor }: PeopleMap, state: People, person: Holder) {
  const known = personIn(state, person)?.knowHow ?? [];
  if (
    !gameActor ||
    person.kind !== "persona" ||
    gameActor.personaId !== person.personaId ||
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

const nameOf = ({ knowHow }: PeopleMap, id: string) =>
  knowHow?.find((kind) => kind.id === id)?.name ?? id;

/** Common literacy and a lesson held by this person are independent ways to read a script. */
function readsWriting(policy: PeopleMap, state: People, person: Holder, objectId: ObjectId) {
  const script = visitorFact(policy, objectId, "script");
  if (script === undefined) return true;
  const reads = visitorFact(policy, VISITOR_BODY_KIND, "reads");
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
export function writingFor(policy: PeopleMap, state: People, person: Holder, objectId: ObjectId) {
  const words = message(policy, objectId);
  if (words === undefined) return;
  return readsWriting(policy, state, person, objectId)
    ? { words }
    : { notice: "There is writing here you cannot read." };
}

/** What someone knows, by name, in the pack's order. */
export function knownTo(policy: PeopleMap, state: People, person: Holder) {
  const known = knowledge(policy, state, person);
  const lessons = personIn(state, person)?.lessons;
  return (policy.knowHow ?? []).flatMap(({ id, name, writingIn }) => {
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

function tracks(skill: Skill) {
  return (
    skill.readsScript !== undefined ||
    skill.writingIn !== undefined ||
    skill.teaching !== undefined ||
    (skill.workedOutBy !== undefined && "act" in skill.workedOutBy)
  );
}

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
      ...(tracks(skill) && { source: "worked-out" }),
    },
  };
}

/** The accepted act after any direct lesson, so reading wins over practice. */
export function practised(
  policy: PeopleMap,
  state: People,
  person: Holder,
  kinds: readonly string[],
): readonly Learned[] {
  const known = knowledge(policy, state, person);
  return (policy.knowHow ?? [])
    .filter(
      ({ id, workedOutBy }) =>
        workedOutBy &&
        "act" in workedOutBy &&
        kinds.includes(workedOutBy.act) &&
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
  const skill = policy.knowHow?.find(({ id }) => id === knowHow);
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
      ...(tracks(skill) && { source: skill.teaching ?? "told" }),
    },
  };
  return { ok: true, name: nameOf(policy, knowHow), events: [event] } as const;
}

/** Reading a thing at hand for what it teaches. Nothing in it that is new is an answer, not an act. */
export function decideReading(
  policy: PeopleMap,
  state: People,
  person: Holder,
  objectId: ObjectId,
) {
  if (
    !visitorBodySenses(policy).includes("sight") ||
    visitorFactRecord(policy, objectId, "writing")?.secret
  )
    return refuse("nothing-to-learn", "There is nothing to learn from that.");
  const writing = writingFor(policy, state, person, objectId);
  if (writing?.notice) return refuse("know-how", writing.notice);
  const kinds = (policy.knowHow ?? []).filter(
    ({ readIn, writingIn }) =>
      readIn?.includes(objectId) || (writingIn === objectId && writing?.words !== undefined),
  );
  if (kinds.length === 0) return refuse("nothing-to-learn", "There is nothing to learn from that.");
  const known = knowledge(policy, state, person);
  const learned = kinds.filter(({ id }) => !known.includes(id));
  if (learned.length === 0) return refuse("already-known", "You already know what it says.");
  return {
    ok: true,
    learned: learned.map(({ id, name }) => ({ id, name })),
    events: learned.map(
      (skill): Learned => ({
        type: "person.learned",
        payload: {
          person,
          knowHow: skill.id,
          by: { kind: "read", objectId },
          ...(tracks(skill) && { source: "read" }),
        },
      }),
    ),
  } as const;
}

/** How tired someone is now, from 0 to the pack's `limit`, in acts of work not yet rested from. */
export function tirednessOf(
  { tiredness }: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
): number {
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
  return policy.tiredness !== undefined &&
    tirednessOf(policy, state, person) >= policy.tiredness.limit
    ? refuse("tired", "You are too tired for that work. Rest a while first.")
    : undefined;
}

/** What one act of work does to whoever does it: the time by which they will be rested moves on. */
export function workDone(
  { tiredness }: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
): readonly Extract<PersonEventData, { type: "person.worked" }>[] {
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
  { tiredness }: PeopleMap,
  state: People & Pick<WorldState, "simulationTime">,
  person: Holder,
  relief: "warm" | "food",
): readonly Extract<PersonEventData, { type: "person.worked" }>[] {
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
