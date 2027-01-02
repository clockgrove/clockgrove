// package-export: *

import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { type Attempt, keyPath, note, refuse, refusedBy, together } from "./faults.js";
import type { GamesState } from "./games.js";

/** What a character does with a subject it knows about ([stances](../../kernel/docs/stances.md)). */
export const STANCES = ["tell", "keep", "dodge", "lie"] as const;
export type Stance = (typeof STANCES)[number];

/** How many records of who closed one subject of one character a world keeps; past it, they merge. */
const MAX_CLOSINGS = 64;
const MAX_PEOPLE = 256;
const MAX_GAMES = 64;
const MAX_SUBJECTS = 64;
/** What is said of a closed subject where the author wrote no line for it. */
const CLOSED = { says: "I have nothing more to say about that.", claims: [] };

const id = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u, "expected a lowercase id");
const objectId = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const words = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value), {
    message: "expected one line of up to 500 characters",
  });
const wording = z
  .string()
  .max(120)
  .refine((value) => tokensOf(value).length > 0, "expected words");
const claim = z.strictObject({
  id,
  says: words,
  heard: z.array(wording).min(1).max(32),
  true: z.literal(true).optional(),
});
const subject = z.strictObject({
  id,
  about: z.array(objectId).min(1).max(16).optional(),
  undo: z.literal("kept").optional(),
  asked: z.array(wording).min(1).max(32),
  facts: z
    .array(z.strictObject({ id, claims: z.array(claim).min(1).max(16) }))
    .min(1)
    .max(16),
});
/** A line of the author's, and every claim it makes, as the author declares it: no rule reads its words. */
const line = z.strictObject({ says: words, claims: z.array(id).max(16) });
const always = { subject: id, tell: line, closed: line };
const guarded = {
  ...always,
  line,
  ends: z.strictObject({ heard: z.union([z.literal("any"), z.array(id).min(1).max(16)]) }),
};
const treated = z.discriminatedUnion("stance", [
  z.strictObject({ ...always, stance: z.literal("tell") }),
  z.strictObject({ ...guarded, stance: z.literal("keep") }),
  z.strictObject({ ...guarded, stance: z.literal("dodge") }),
  z.strictObject({ ...guarded, stance: z.literal("lie"), claim: id }),
]);
const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  subjects: z.array(subject).min(1).max(MAX_SUBJECTS),
  characters: z
    .array(
      z.strictObject({
        actorId: objectId,
        believes: z.array(id).max(256),
        /** Said when a subject it has no stance for is closed. */
        closed: line.optional(),
        subjects: z.array(treated).max(MAX_SUBJECTS),
      }),
    )
    .min(1)
    .max(256),
});

export type StancesPolicy = z.infer<typeof policySchema>;
export type StanceSubject = z.infer<typeof subject>;
export type StanceClaim = z.infer<typeof claim>;
export type SubjectTreatment = z.infer<typeof treated>;
type StanceLine = z.infer<typeof line>;
type StanceCharacter = StancesPolicy["characters"][number];

const speaker = z.strictObject({ principalId: objectId, personaId: objectId });
/** Someone who talks with a character: a persona alone may be several people's. */
export type StanceSpeaker = z.infer<typeof speaker>;

const recordId = z.string().min(1).max(700);
const closing = z.strictObject({
  id: recordId,
  claimId: id,
  people: z.array(speaker).min(1).max(MAX_PEOPLE),
  games: z.array(recordId).max(MAX_GAMES),
  everyone: z.literal(true).optional(),
});
type Closing = z.infer<typeof closing>;
const stateSchema = z.strictObject({
  ended: z.array(z.strictObject({ actorId: objectId, subjectId: id, claimId: id })),
  closed: z
    .array(closing.extend({ actorId: objectId, subjectId: id }))
    .refine((all) => new Set(all.map((one) => one.id)).size === all.length, "ids must be unique"),
});
/** The stances something true has ended, and the subjects something false has closed. */
export type StancesState = z.infer<typeof stateSchema>;
export const stanceClosures = stateSchema.shape.closed;

const claimed = z.strictObject({ claimId: id, says: words });
/** What a subject's part of a message did, whether or not the reply speaks to it. */
const heardOf = z.strictObject({
  subjectId: id,
  /** The claims it heard about the subject just now. */
  heard: z.array(id),
  /** What this changed: the stance ended, the subject closed, or closings lifted or replaced. */
  ends: z.strictObject({ claimId: id }).optional(),
  closes: closing.optional(),
  opens: z.array(recordId).min(1).optional(),
});
const answer = heardOf.extend({
  /** What the pack declares, and what the character did now. */
  stance: z.enum(STANCES),
  gave: z.enum([...STANCES, "closed"]),
  /** The line and its declared claims, beside what the character believes of the subject and of those. */
  said: z.strictObject({ words, claims: z.array(claimed) }),
  believed: z.array(claimed),
  reason: z.discriminatedUnion("because", [
    z.strictObject({ because: z.enum(["declared", "undeclared"]) }),
    z.strictObject({ because: z.enum(["heard-true", "heard-false"]), claimId: id }),
  ]),
});
const answeredSchema = z
  .strictObject({
    actorId: objectId,
    speaker,
    /** The source of every heard ID, including those left unanswered. */
    hearing: z
      .discriminatedUnion("source", [
        z.strictObject({ source: z.literal("wording") }),
        z.strictObject({ source: z.literal("model"), model: objectId }),
      ])
      .optional(),
    /** The journal admits four answers. New speech selects one in answerSubjects. */
    answers: z.array(answer).max(4),
    /** The subjects it heard of and said nothing on. */
    unanswered: z.array(heardOf).min(1).max(MAX_SUBJECTS).optional(),
  })
  .refine(({ answers, unanswered }) => answers.length > 0 || unanswered !== undefined);
type StanceAnswer = z.infer<typeof answer>;
/** What a character answered on the subjects it was asked about, and why. */
export type StancesAnswered = z.infer<typeof answeredSchema>;
export type StanceEventData = Readonly<{ type: "social.answered"; payload: StancesAnswered }>;

function parse(schema: z.ZodType, value: unknown, at: string): void {
  refuse(schemaFaults(schema.safeParse(value).error?.issues ?? [], at));
}
const schemaFaults = (issues: readonly z.core.$ZodIssue[], at: string) =>
  issues.map(({ path, message }) => new DomainValidationError(`${at}${keyPath(path)}`, message));

export function validateStancesState(value: unknown): asserts value is StancesState {
  parse(stateSchema, value, "state.stances");
}
export function validateStancesAnswered(value: unknown): asserts value is StancesAnswered {
  parse(answeredSchema, value, "event.payload");
}

/** A message's words, as wordings are compared: case, punctuation and apostrophes aside. */
function tokensOf(text: string): readonly string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’‘ʼ]/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const NEGATIONS = new Set(
  `not never no nobody neither nor cannot cant dont didnt doesnt isnt wasnt werent arent hasnt havent
   hadnt wont wouldnt couldnt shouldnt aint without`.split(/\s+/u),
);
/** What follows a negation that denies nothing said after it: "no doubt", "nobody knows". */
const NO_DENIAL =
  /^(?:no (?:doubt|question|wonder|matter)|not (?:only|just|merely)|(?:nobody|no one) (?:knows|knew))\b/u;
/** What denies the words right before it. */
const DENIED_AFTER =
  /^(?:no (?:longer|more)|never happened|(?:is |was )?(?:not|never|isnt|wasnt) (?:true|so|right|the case))\b/u;
/** Where one statement ends and another begins inside a sentence: at a stop, or after such a word. */
const STOPS = /[,;:()\u2013\u2014]/u;
const JOINS = new Set("and but because since although though while why how".split(" "));

interface Heard {
  readonly tokens: readonly string[];
  /** The clause each word stands in, and whether that word's sentence asks. */
  readonly clause: readonly number[];
  readonly asks: readonly boolean[];
}

function listen(text: string): Heard {
  const tokens: string[] = [];
  const clause: number[] = [];
  const asks: boolean[] = [];
  let at = 0;
  // A stop inside a word, as in a time or a number, ends nothing.
  for (const sentence of text.match(/(?:[^.!?\n]|[.!?](?=[^\s.!?]))+[.!?]*/gu) ?? []) {
    const question = /\?[.!?]*$/u.test(sentence);
    for (const part of sentence.split(STOPS)) {
      at += 1;
      for (const token of tokensOf(part)) {
        tokens.push(token);
        clause.push(at);
        asks.push(question);
        if (JOINS.has(token)) at += 1;
      }
    }
  }
  return { tokens, clause, asks };
}

/** Where a wording's words stand together in what was heard, first to last. */
function placesOf({ tokens }: Heard, wanted: readonly string[]): readonly number[] {
  const places: number[] = [];
  for (let at = 0; at + wanted.length <= tokens.length; at += 1)
    if (wanted.every((word, index) => tokens[at + index] === word)) places.push(at);
  return places;
}

interface Named {
  readonly claim: StanceClaim;
  readonly at: number;
  /** Said to be so, and neither asked nor denied. */
  readonly claimed: boolean;
}

/** Whether the words from `at` to `end` are denied where they stand. */
function denied({ tokens, clause }: Heard, at: number, end: number): boolean {
  const denies = (index: number) =>
    NEGATIONS.has(tokens[index]!) && !NO_DENIAL.test(tokens.slice(index, index + 3).join(" "));
  for (let index = at - 1; index >= 0 && clause[index] === clause[at]; index -= 1)
    if (denies(index)) return true;
  const rest = tokens
    .slice(end, end + 4)
    .filter((_, index) => clause[end + index] === clause[end - 1]);
  return DENIED_AFTER.test(rest.join(" "));
}

/** The claims of one fact that a message names, where a longer wording hides a shorter one inside it. */
function namedIn(heard: Heard, claims: readonly StanceClaim[]): readonly Named[] {
  const found = claims
    .flatMap((claim) =>
      claim.heard.flatMap((wording) => {
        const { length } = tokensOf(wording);
        return placesOf(heard, tokensOf(wording)).map((at) => ({ claim, at, end: at + length }));
      }),
    )
    .sort((left, right) => right.end - right.at - (left.end - left.at) || left.at - right.at);
  const kept: typeof found = [];
  for (const one of found)
    if (!kept.some(({ at, end }) => one.at < end && at < one.end)) kept.push(one);
  return kept
    .sort((left, right) => left.at - right.at)
    .map(({ claim, at, end }) => ({
      claim,
      at,
      claimed: !heard.asks[end - 1] && !denied(heard, at, end),
    }));
}

const characterOf = (policy: StancesPolicy | undefined, actorId: string) =>
  policy?.characters.find((one) => one.actorId === actorId);

/**
 * How a character treats a subject: as declared, or, where it knows of one it has no stance for, by
 * telling what it believes in the author's words. Undefined for a subject it knows nothing of.
 */
function treatmentOf(
  { believes, subjects, closed = CLOSED }: StanceCharacter,
  { id: subjectId, facts }: StanceSubject,
): (SubjectTreatment & { readonly undeclared?: true }) | undefined {
  const declared = subjects.find((one) => one.subject === subjectId);
  if (declared !== undefined) return declared;
  const known = facts.flatMap(({ claims }) => claims).filter((one) => believes.includes(one.id));
  if (known.length === 0) return undefined;
  const tell = {
    says: known.map(({ says }) => says).join(" "),
    claims: known.map((one) => one.id),
  };
  return { subject: subjectId, stance: "tell", tell, closed, undeclared: true };
}

export const hearingReceipt = z.strictObject({
  subjects: z.array(id).max(MAX_SUBJECTS),
  claims: z.array(id).max(MAX_SUBJECTS * 16),
  hearingModel: objectId,
  repeat: z.boolean().optional(),
});

/** Only vocabulary goes to the reader. Eligibility and the mapping to IDs stay here. */
export function stanceReading(policy: StancesPolicy | undefined, actorId: string) {
  const character = characterOf(policy, actorId);
  if (!policy || !character || (!character.subjects.length && !character.believes.length))
    return undefined;
  let choice = 0;
  const menu = policy.subjects.map(({ asked, facts }, subject) => ({
    name: `s${subject}`,
    asked,
    facts: facts.map(({ claims }, fact) => ({
      name: `f${subject}_${fact}`,
      claims: claims.map(({ says, heard }) => ({ label: `c${choice++}`, says, heard })),
    })),
  }));
  return {
    menu,
    resolve(
      raised: Readonly<Record<string, boolean>>,
      selections: Readonly<Record<string, string>>,
    ): StancesHeard | undefined {
      const subjects: string[] = [];
      const claims: string[] = [];
      for (const [index, item] of menu.entries()) {
        const subject = policy.subjects[index]!;
        const mentioned = raised[item.name];
        if (mentioned === undefined) return undefined;
        const stated: string[] = [];
        for (const [position, fact] of item.facts.entries()) {
          const label = selections[fact.name];
          if (label === "none") continue;
          const picked = fact.claims.findIndex((claim) => claim.label === label);
          if (picked < 0) return undefined;
          stated.push(subject.facts[position]!.claims[picked]!.id);
        }
        if ((mentioned || stated.length) && treatmentOf(character, subject) !== undefined) {
          subjects.push(subject.id);
          claims.push(...stated);
        }
      }
      return { subjects, claims };
    },
  };
}

/** What a message raises with a character and what it claims. */
export interface StancesHeard {
  readonly hearingModel?: string;
  readonly subjects: readonly string[];
  readonly claims: readonly string[];
}

/**
 * The subjects a message raises that a character knows of and the claims it makes about them, by the
 * author's wordings alone. Undefined when it raises none, and the character answers as it always does.
 */
export function hearSubjects(
  policy: StancesPolicy | undefined,
  actorId: string,
  text: string,
): StancesHeard | undefined {
  const character = characterOf(policy, actorId);
  if (policy === undefined || character === undefined) return undefined;
  const heard = listen(text);
  const raised = policy.subjects
    .filter((one) => treatmentOf(character, one) !== undefined)
    .flatMap(({ id: subjectId, asked, facts }) => {
      const named = facts.map(({ claims }) => namedIn(heard, claims));
      const at = Math.min(
        ...asked.flatMap((wording) => placesOf(heard, tokensOf(wording))),
        ...named.flat().map((one) => one.at),
      );
      // Of one fact, what a message says last is what it says.
      const claims = named.flatMap((all) => all.findLast(({ claimed }) => claimed)?.claim.id ?? []);
      return Number.isFinite(at) ? [{ subject: subjectId, at, claims }] : [];
    })
    .sort((left, right) => left.at - right.at);
  if (raised.length === 0) return undefined;
  return {
    subjects: raised.map((one) => one.subject),
    claims: raised.flatMap(({ claims }) => claims),
  };
}

const subjectOf = (policy: StancesPolicy, subjectId: string): StanceSubject =>
  policy.subjects.find((one) => one.id === subjectId)!;

/** Who a speaker is with: the players of their open games, and whether the whole world is one game. */
export interface StanceCompany {
  readonly people: readonly StanceSpeaker[];
  readonly games: readonly string[];
  readonly everyone: boolean;
}

const sameSpeaker = (one: StanceSpeaker, two: StanceSpeaker) =>
  one.personaId === two.personaId && one.principalId === two.principalId;

/** Whether a closing holds against everyone the speaker is with, whoever joins their games later. */
const covers = (one: Closing, { people, games, everyone }: StanceCompany) =>
  one.everyone === true ||
  (!everyone &&
    people.every((person) => one.people.some((other) => sameSpeaker(person, other))) &&
    games.every((game) => one.games.includes(game)));

/** The games whose closings apply to this speaker, including games joined later. */
export function stanceGames(open: GamesState["open"], speaker: StanceSpeaker) {
  return open.filter(({ players }) =>
    players.some((person) => person.status === "playing" && sameSpeaker(person, speaker)),
  );
}

function closedTo(one: Closing, speaker: StanceSpeaker, games: readonly string[]) {
  return (
    one.everyone ||
    one.people.some((person) => sameSpeaker(person, speaker)) ||
    one.games.some((game) => games.includes(game))
  );
}

/** Match a delivered line to its subject without treating the player's own words as evidence.
 * The world still decides what may be said if the player asks to hear it again. */
export function stanceReplies(
  policy: StancesPolicy,
  state: StancesState,
  actorId: string,
  speaker: StanceSpeaker,
  games: readonly string[],
) {
  const character = characterOf(policy, actorId);
  if (!character) return [];
  return policy.subjects.flatMap((subject) => {
    const treatment = treatmentOf(character, subject);
    if (!treatment) return [];
    const current = (one: { actorId: string; subjectId: string }) =>
      one.actorId === actorId && one.subjectId === subject.id;
    const closed = state.closed.some((one) => current(one) && closedTo(one, speaker, games));
    const line = closed
      ? treatment.closed
      : treatment.stance === "tell" || state.ended.some(current)
        ? treatment.tell
        : treatment.line;
    return [{ subject: subject.id, words: line.says, closed }];
  });
}

/**
 * What a character answers on each subject raised, by the rules alone: the stance the pack declares,
 * until something true ends it, and the closed line to whoever told it what it knows to be false.
 * All that was heard counts, whether or not the reply speaks to it. Undefined when a subject or claim
 * is none the character knows of.
 */
export function answerSubjects(
  policy: StancesPolicy,
  state: StancesState | undefined,
  { actorId, speaker }: Pick<StancesAnswered, "actorId" | "speaker">,
  heard: StancesHeard,
  company: StanceCompany,
  /** Names what this closes; one command's id, as a retry repeats it. */
  commandId: string,
  /** Something else is said in the character's place: it hears, and says nothing. */
  silent = false,
): Pick<StancesAnswered, "answers" | "unanswered"> | undefined {
  const character = characterOf(policy, actorId);
  const unknown = new Set(heard.claims);
  const answers = heard.subjects.map((subjectId): StanceAnswer | undefined => {
    const about = subjectOf(policy, subjectId);
    const treatment = character && about && treatmentOf(character, about);
    if (character === undefined || treatment === undefined) return undefined;
    const { facts } = about;
    const claims = facts.flatMap((fact) => fact.claims);
    const told = claims.filter((one) => unknown.delete(one.id));
    const truth = told.find((one) => one.true);
    const falsehood = told.find(
      (one) =>
        !one.true &&
        facts
          .find((fact) => fact.claims.includes(one))!
          .claims.some((other) => other.true && character.believes.includes(other.id)),
    );
    const ended = state?.ended.find(
      (one) => one.actorId === actorId && one.subjectId === subjectId,
    )?.claimId;
    const guarded = treatment.stance === "tell" ? undefined : treatment;
    const ending = told.find(
      (one) => one.true && (guarded?.ends.heard === "any" || guarded?.ends.heard.includes(one.id)),
    );
    const ends = ended === undefined ? ending?.id : undefined;
    const shut = (state?.closed ?? []).filter(
      (one) =>
        one.actorId === actorId &&
        one.subjectId === subjectId &&
        closedTo(one, speaker, company.games),
    );
    const people = [
      speaker,
      ...company.people.filter((person) => !sameSpeaker(person, speaker)),
    ].map(({ principalId, personaId }) => ({ principalId, personaId }));
    const present = { ...company, people };
    // Something true opens the subject, whatever else was said with it. Something false closes it to
    // all who are with the speaker now, in place of what held against fewer of them.
    const closes = truth || shut.some((one) => covers(one, present)) ? undefined : falsehood?.id;
    const closedBy = truth ? undefined : (closes ?? shut[0]?.claimId);
    const closing: Closing | undefined =
      closes === undefined
        ? undefined
        : {
            id: `${commandId}:${subjectId}`,
            claimId: closes,
            people,
            games: [...company.games],
            ...(company.everyone ? { everyone: true as const } : {}),
          };
    const opens = shut.filter(
      (one) => truth || (closing && covers(closing, { ...one, everyone: one.everyone === true })),
    );
    const heardTrue = ended ?? ends;
    const [gave, line, reason]: readonly [
      StanceAnswer["gave"],
      StanceLine,
      StanceAnswer["reason"],
    ] =
      closedBy !== undefined
        ? ["closed", treatment.closed, { because: "heard-false", claimId: closedBy }]
        : guarded === undefined || heardTrue !== undefined
          ? [
              "tell",
              treatment.tell,
              guarded === undefined || heardTrue === undefined
                ? { because: treatment.undeclared ? "undeclared" : "declared" }
                : { because: "heard-true", claimId: heardTrue },
            ]
          : [guarded.stance, guarded.line, { because: "declared" }];
    // Beside a line about another subject stands what it believes of that one too.
    const believed = policy.subjects
      .flatMap((one) => one.facts)
      .filter(
        (fact) => facts.includes(fact) || fact.claims.some((one) => line.claims.includes(one.id)),
      )
      .flatMap((fact) => fact.claims)
      .filter((one) => character.believes.includes(one.id));
    const shown = ({ id: claimId, says }: StanceClaim) => ({ claimId, says });
    return {
      subjectId,
      stance: treatment.stance,
      gave,
      said: {
        words: line.says,
        claims: allClaims(policy)
          .filter((one) => line.claims.includes(one.id))
          .map(shown),
      },
      believed: believed.map(shown),
      heard: told.map((one) => one.id),
      reason,
      ...(ends === undefined ? {} : { ends: { claimId: ends } }),
      ...(closing === undefined ? {} : { closes: closing }),
      ...(opens.length > 0 ? { opens: opens.map((one) => one.id) } : {}),
    };
  });
  if (unknown.size > 0 || answers.includes(undefined)) return undefined;
  const all = answers as StanceAnswer[];
  const spoken = silent ? 0 : 1;
  const unanswered = all.slice(spoken).map(({ subjectId, heard, ends, closes, opens }) => ({
    subjectId,
    heard,
    ...(ends && { ends }),
    ...(closes && { closes }),
    ...(opens && { opens }),
  }));
  return { answers: all.slice(0, spoken), ...(unanswered.length > 0 ? { unanswered } : {}) };
}

type Closed = StancesState["closed"][number];

/**
 * One subject's closings within their bound, none lost: the oldest two that fit in one record merge,
 * and where none do, the subject closes to everyone. Whoever brings the truth opens what they share.
 */
function bounded(all: readonly Closed[]): readonly Closed[] {
  if (all.length <= MAX_CLOSINGS) return all;
  // Two closed by one claim first, so that each keeps its reason.
  const pairs = all.flatMap((one, index) => all.slice(index + 1).map((two) => [one, two] as const));
  for (const alike of [true, false])
    for (const [one, two] of pairs) {
      if ((one.claimId === two.claimId) !== alike) continue;
      const people = [
        ...one.people,
        ...two.people.filter((person) => !one.people.some((other) => sameSpeaker(person, other))),
      ];
      const games = [...new Set([...one.games, ...two.games])];
      if (people.length > MAX_PEOPLE || games.length > MAX_GAMES) continue;
      const everyone = one.everyone || two.everyone ? { everyone: true as const } : {};
      return all.flatMap((each) =>
        each === two ? [] : each === one ? [{ ...one, people, games, ...everyone }] : [each],
      );
    }
  return [{ ...all[0]!, everyone: true }];
}

/** The state after an answer, from its record alone. */
export function applyAnswers(
  { ended, closed }: StancesState = { ended: [], closed: [] },
  { actorId, answers, unanswered = [] }: StancesAnswered,
): StancesState {
  const heard = [...answers, ...unanswered];
  const opened = new Set(heard.flatMap(({ opens }) => opens ?? []));
  return {
    ended: [
      ...ended,
      ...heard.flatMap(({ subjectId, ends }) => (ends ? [{ actorId, subjectId, ...ends }] : [])),
    ],
    closed: heard.reduce<readonly Closed[]>(
      (all, { subjectId, closes }) => {
        if (closes === undefined) return all;
        const same = (one: Closed) => one.actorId === actorId && one.subjectId === subjectId;
        return [
          ...all.filter((one) => !same(one)),
          ...bounded([...all.filter(same), { actorId, subjectId, ...closes }]),
        ];
      },
      closed.filter((one) => !opened.has(one.id)),
    ) as Closed[],
  };
}

/**
 * The subjects a character does not tell now, with the things each is about: its memories of those
 * stay out of what a model or a scripted answer may use.
 */
export function guardedSubjects(
  policy: StancesPolicy | undefined,
  state: Pick<StancesState, "ended"> | undefined,
  actorId: string,
): readonly { readonly id: string; readonly about: readonly string[] }[] {
  return (characterOf(policy, actorId)?.subjects ?? []).flatMap(
    ({ stance, subject: subjectId }) => {
      const { about } = subjectOf(policy!, subjectId);
      const ended = state?.ended.some(
        (one) => one.actorId === actorId && one.subjectId === subjectId,
      );
      return stance === "tell" || ended || about === undefined ? [] : [{ id: subjectId, about }];
    },
  );
}

const allClaims = (policy: Pick<StancesPolicy, "subjects">): readonly StanceClaim[] =>
  policy.subjects.flatMap(({ facts }) => facts).flatMap(({ claims }) => claims);

export function validateStancesPolicy(value: unknown): asserts value is StancesPolicy {
  together<void>((attempt) => checkStances(value, attempt));
}

function checkStances(value: unknown, attempt: Attempt): void {
  const root = "policy.stances";
  const issues = policySchema.safeParse(value).error?.issues ?? [];
  attempt(() => refuse(schemaFaults(issues, root)));
  const refused = refusedBy(issues);
  const policy = value as StancesPolicy;
  const bad = (path: string, message: string) =>
    note(attempt, new DomainValidationError(`${root}.${path}`, message));
  const distinct = (values: readonly string[], path: string, member = "") => {
    values.forEach((one, at) => {
      if (one !== undefined && values.indexOf(one) < at)
        bad(`${path}[${at}]${member}`, "named twice");
    });
  };
  distinct(
    policy.subjects.map((one) => one?.id),
    "subjects",
    ".id",
  );
  const claimIds = new Set<string>();
  for (const [s, subject] of policy.subjects.entries()) {
    if (refused("subjects", s)) continue;
    const { asked, facts } = subject;
    const at = `subjects[${s}]`;
    distinct(
      asked.map((wording) => tokensOf(wording).join(" ")),
      `${at}.asked`,
    );
    distinct(
      facts.map((fact) => fact.id),
      `${at}.facts`,
      ".id",
    );
    for (const [f, { claims }] of facts.entries()) {
      const here = `${at}.facts[${f}].claims`;
      if (claims.filter((one) => one.true).length !== 1)
        bad(here, "exactly one claim of a fact is true");
      const wordings = new Set<string>();
      for (const [c, one] of claims.entries()) {
        if (claimIds.has(one.id)) bad(`${here}[${c}].id`, "named twice");
        claimIds.add(one.id);
        for (const [w, wording] of one.heard.entries()) {
          const key = tokensOf(wording).join(" ");
          if (wordings.has(key))
            bad(`${here}[${c}].heard[${w}]`, "one wording claims two things of one fact");
          wordings.add(key);
        }
      }
    }
  }
  distinct(
    policy.characters.map((one) => one?.actorId),
    "characters",
    ".actorId",
  );
  // What a character is held to is in the subjects.
  if (refused("subjects")) return;
  for (const [index, character] of policy.characters.entries())
    if (!refused("characters", index))
      checkCharacter(policy, character, `characters[${index}]`, distinct, bad);
}

function checkCharacter(
  policy: StancesPolicy,
  character: StanceCharacter,
  at: string,
  distinct: (values: readonly string[], path: string, member?: string) => void,
  bad: (path: string, message: string) => void,
): void {
  const { believes, subjects, closed } = character;
  const facts = policy.subjects.flatMap((one) => one.facts);
  const factOf = (claimId: string) =>
    facts.find(({ claims }) => claims.some((one) => one.id === claimId));
  const claimOf = (claimId: string) => factOf(claimId)?.claims.find((one) => one.id === claimId);
  for (const [b, claimId] of believes.entries()) {
    if (factOf(claimId) === undefined) bad(`${at}.believes[${b}]`, "unknown claim");
    if (believes.slice(0, b).some((other) => factOf(other) === factOf(claimId)))
      bad(`${at}.believes[${b}]`, "believes two claims of one fact");
  }
  distinct(
    subjects.map(({ subject: subjectId }) => subjectId),
    `${at}.subjects`,
    ".subject",
  );
  /** Checks the claims a line declares: each once, and only what its speaker believes at the start. */
  const honest = ({ claims }: StanceLine, path: string) => {
    distinct(claims, `${path}.claims`);
    for (const [c, claimId] of claims.entries())
      if (!believes.includes(claimId))
        bad(
          `${path}.claims[${c}]`,
          factOf(claimId) === undefined
            ? "unknown claim"
            : "a line claims only what the character believes at the start",
        );
  };
  if (closed !== undefined) honest(closed, `${at}.closed`);
  for (const one of policy.subjects) {
    const treatment = treatmentOf(character, one);
    if (!treatment?.undeclared) continue;
    if (treatment.tell.says.length > 500)
      bad(`${at}.believes`, `says over 500 characters of "${one.id}", which it has no stance for`);
  }
  for (const [t, treatment] of subjects.entries()) {
    const here = `${at}.subjects[${t}]`;
    const declared = policy.subjects.find((one) => one.id === treatment.subject);
    if (declared === undefined) {
      bad(`${here}.subject`, "unknown subject");
      continue;
    }
    honest(treatment.tell, `${here}.tell`);
    honest(treatment.closed, `${here}.closed`);
    if (treatment.stance === "tell") continue;
    if (treatment.stance === "lie") {
      const fact = declared.facts.find(({ claims }) =>
        claims.some((one) => one.id === treatment.claim),
      );
      if (fact === undefined) bad(`${here}.claim`, "a lie is one claim about its subject");
      if (claimOf(treatment.claim)?.true) bad(`${here}.claim`, "a lie claims something false");
      if (
        believes.includes(treatment.claim) ||
        !fact?.claims.some((one) => believes.includes(one.id))
      )
        bad(`${here}.claim`, "a lie is against what the character believes");
      const { claims } = treatment.line;
      if (claims.length !== 1 || claims[0] !== treatment.claim)
        bad(`${here}.line.claims`, "a lie's line makes its one claim and no other");
    } else honest(treatment.line, `${here}.line`);
    if (treatment.stance === "dodge")
      for (const [c, claimId] of treatment.line.claims.entries())
        if (!claimOf(claimId)?.true)
          bad(`${here}.line.claims[${c}]`, "a dodge says only what is true");
    const { heard } = treatment.ends;
    if (heard === "any") continue;
    distinct(heard, `${here}.ends.heard`);
    for (const [h, claimId] of heard.entries())
      if (
        !claimOf(claimId)?.true ||
        !declared.facts.some(({ claims }) => claims.some((one) => one.id === claimId))
      )
        bad(`${here}.ends.heard[${h}]`, "only a true claim about the subject ends a stance");
  }
}

/** The first person or thing the policy names that is not there, as its path. */
export function stancesDisagreement(
  policy: StancesPolicy | undefined,
  is: {
    readonly character: (objectId: string) => boolean;
    readonly thing: (objectId: string) => boolean;
  },
): string | undefined {
  for (const [index, { actorId }] of (policy?.characters ?? []).entries())
    if (!is.character(actorId)) return `characters[${index}].actorId`;
  for (const [index, { about = [] }] of (policy?.subjects ?? []).entries()) {
    const at = about.findIndex((one) => !is.thing(one));
    if (at >= 0) return `subjects[${index}].about[${at}]`;
  }
  return undefined;
}
