// package-export: *

import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";

/** What a character does with a subject it knows about ([stances](../../kernel/docs/stances.md)). */
export const STANCES = ["tell", "keep", "dodge", "lie"] as const;
export type Stance = (typeof STANCES)[number];

/** How many closed subjects a world keeps. An older one opens again. */
export const MAX_CLOSED_SUBJECTS = 1024;
/** How many subjects one message raises: the first ones it names. */
export const MAX_SUBJECTS_RAISED = 4;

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
  asked: z.array(wording).min(1).max(32),
  facts: z
    .array(z.strictObject({ id, claims: z.array(claim).min(1).max(16) }))
    .min(1)
    .max(16),
});
const always = { subject: id, tell: words, closed: words };
const guarded = {
  ...always,
  line: words,
  ends: z.strictObject({ heard: z.union([z.literal("any"), z.array(id).min(1).max(16)]) }),
};
const treated = z.discriminatedUnion("stance", [
  z.strictObject({ ...always, stance: z.literal("tell") }),
  z.strictObject({ ...guarded, stance: z.literal("keep") }),
  z.strictObject({ ...guarded, stance: z.literal("dodge"), states: z.array(id).min(1).max(16) }),
  z.strictObject({ ...guarded, stance: z.literal("lie"), claim: id }),
]);
const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  subjects: z.array(subject).min(1).max(64),
  characters: z
    .array(
      z.strictObject({
        actorId: objectId,
        believes: z.array(id).max(256),
        subjects: z.array(treated).min(1).max(64),
      }),
    )
    .min(1)
    .max(256),
});

export type StancesPolicy = z.infer<typeof policySchema>;
export type StanceSubject = z.infer<typeof subject>;
export type StanceClaim = z.infer<typeof claim>;
export type SubjectTreatment = z.infer<typeof treated>;
type StanceCharacter = StancesPolicy["characters"][number];

const speaker = z.strictObject({ principalId: objectId, personaId: objectId });
/** Someone who talks with a character: a persona alone may be several people's. */
export type StanceSpeaker = z.infer<typeof speaker>;

const recordId = z.string().min(1).max(700);
const closing = z.strictObject({
  id: recordId,
  claimId: id,
  people: z.array(speaker).min(1).max(256),
  games: z.array(recordId).max(64),
  everyone: z.literal(true).optional(),
});
const stateSchema = z.strictObject({
  ended: z.array(z.strictObject({ actorId: objectId, subjectId: id, claimId: id })),
  closed: z
    .array(closing.extend({ actorId: objectId, subjectId: id }))
    .max(MAX_CLOSED_SUBJECTS)
    .refine((all) => new Set(all.map((one) => one.id)).size === all.length, "ids must be unique"),
});
/** The stances something true has ended, and the subjects something false has closed. */
export type StancesState = z.infer<typeof stateSchema>;

const claimed = z.strictObject({ claimId: id, says: words });
const answer = z.strictObject({
  subjectId: id,
  /** What the pack declares, and what the character did now. */
  stance: z.enum(STANCES),
  gave: z.enum([...STANCES, "closed"]),
  /** The author's line, with what it claims, beside what the character believes of the subject. */
  said: z.strictObject({ words, claims: z.array(claimed) }),
  believed: z.array(claimed),
  /** The claims it heard about the subject just now. */
  heard: z.array(id),
  reason: z.discriminatedUnion("because", [
    z.strictObject({ because: z.literal("declared") }),
    z.strictObject({ because: z.enum(["heard-true", "heard-false"]), claimId: id }),
  ]),
  /** What this changed: the stance ended, the subject closed, or closed ones opened again. */
  ends: z.strictObject({ claimId: id }).optional(),
  closes: closing.optional(),
  opens: z.array(recordId).min(1).optional(),
});
const answeredSchema = z.strictObject({
  actorId: objectId,
  speaker,
  answers: z.array(answer).min(1).max(MAX_SUBJECTS_RAISED),
});
export type StanceAnswer = z.infer<typeof answer>;
/** What a character answered on the subjects it was asked about, and why. */
export type StancesAnswered = z.infer<typeof answeredSchema>;
export type StanceEventData = Readonly<{ type: "social.answered"; payload: StancesAnswered }>;

function parse(schema: z.ZodType, value: unknown, at: string): void {
  const parsed = schema.safeParse(value);
  if (parsed.success) return;
  const issue = parsed.error.issues[0];
  const path = issue?.path.map((key) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`));
  throw new DomainValidationError(`${at}${path?.join("") ?? ""}`, issue?.message ?? "invalid");
}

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
  `not never no nobody cannot cant dont didnt doesnt isnt wasnt werent arent hasnt havent hadnt
   wont wouldnt couldnt shouldnt aint without`.split(/\s+/u),
);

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
    for (const part of sentence.split(/[,;:()\u2013\u2014]|\bbut\b/iu)) {
      at += 1;
      for (const token of tokensOf(part)) {
        tokens.push(token);
        clause.push(at);
        asks.push(question);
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

/** The claims of one fact that a text names, where a longer wording hides a shorter one inside it. */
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
    .map(({ claim, at, end }) => {
      const clauses = new Set(heard.clause.slice(at, end));
      const denied = heard.tokens.some(
        (word, index) =>
          (index < at || index >= end) && clauses.has(heard.clause[index]!) && NEGATIONS.has(word),
      );
      return { claim, at, claimed: !denied && !heard.asks[end - 1] };
    });
}

/** The claims a line of the author's makes, by the wordings a player's words are read with. */
function claimsIn(policy: Pick<StancesPolicy, "subjects">, line: string): readonly StanceClaim[] {
  const heard = listen(line);
  return policy.subjects
    .flatMap(({ facts }) => facts)
    .flatMap(({ claims }) => namedIn(heard, claims))
    .filter(({ claimed }) => claimed)
    .map(({ claim }) => claim);
}

const characterOf = (policy: StancesPolicy | undefined, actorId: string) =>
  policy?.characters.find((one) => one.actorId === actorId);

/** What a message raises with a character, and what it claims. */
export interface StancesHeard {
  readonly subjects: readonly string[];
  readonly claims: readonly string[];
}

/**
 * The declared subjects a message raises with a character and the claims it makes about them, by the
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
  const raised = character.subjects
    .flatMap((treatment) => {
      const { asked, facts } = subjectOf(policy, treatment.subject);
      const named = facts.map(({ claims }) => namedIn(heard, claims));
      const at = Math.min(
        ...asked.flatMap((wording) => placesOf(heard, tokensOf(wording))),
        ...named.flat().map((one) => one.at),
      );
      // Of one fact, what a message says last is what it says.
      const claims = named.flatMap((all) => all.findLast(({ claimed }) => claimed)?.claim.id ?? []);
      return Number.isFinite(at) ? [{ subject: treatment.subject, at, claims }] : [];
    })
    .sort((left, right) => left.at - right.at)
    .slice(0, MAX_SUBJECTS_RAISED);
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

/**
 * What a character answers on each subject raised, by the rules alone: the stance the pack declares,
 * until something true ends it, and the closed line to whoever told it what it knows to be false.
 * Undefined when a subject or claim is none of those the pack declares for it.
 */
export function answerSubjects(
  policy: StancesPolicy,
  state: StancesState | undefined,
  { actorId, speaker }: Pick<StancesAnswered, "actorId" | "speaker">,
  heard: StancesHeard,
  company: StanceCompany,
  /** Names what this closes; one command's id, as a retry repeats it. */
  commandId: string,
): readonly StanceAnswer[] | undefined {
  const character = characterOf(policy, actorId);
  const unknown = new Set(heard.claims);
  const answers = heard.subjects.map((subjectId): StanceAnswer | undefined => {
    const treatment = character?.subjects.find((one) => one.subject === subjectId);
    if (character === undefined || treatment === undefined) return undefined;
    const { facts } = subjectOf(policy, subjectId);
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
        (one.everyone ||
          one.people.some((person) => sameSpeaker(person, speaker)) ||
          one.games.some((game) => company.games.includes(game))),
    );
    // Something true opens the subject, whatever else was said with it.
    const closes = truth || shut.length > 0 ? undefined : falsehood?.id;
    const closedBy = truth ? undefined : (shut[0]?.claimId ?? closes);
    const heardTrue = ended ?? ends;
    const believed = claims.filter((one) => character.believes.includes(one.id));
    const [gave, line, reason]: readonly [StanceAnswer["gave"], string, StanceAnswer["reason"]] =
      closedBy !== undefined
        ? ["closed", treatment.closed, { because: "heard-false", claimId: closedBy }]
        : guarded === undefined || heardTrue !== undefined
          ? [
              "tell",
              treatment.tell,
              guarded === undefined || heardTrue === undefined
                ? { because: "declared" }
                : { because: "heard-true", claimId: heardTrue },
            ]
          : [guarded.stance, guarded.line, { because: "declared" }];
    const stated = new Set([
      ...(gave === "dodge" && guarded?.stance === "dodge" ? guarded.states : []),
      ...(gave === "lie" && guarded?.stance === "lie" ? [guarded.claim] : []),
      ...claimsIn(policy, line).map((one) => one.id),
    ]);
    const shown = ({ id: claimId, says }: StanceClaim) => ({ claimId, says });
    return {
      subjectId,
      stance: treatment.stance,
      gave,
      said: {
        words: line,
        claims: allClaims(policy)
          .filter((one) => stated.has(one.id))
          .map(shown),
      },
      believed: believed.map(shown),
      heard: told.map((one) => one.id),
      reason,
      ...(ends === undefined ? {} : { ends: { claimId: ends } }),
      ...(closes === undefined
        ? {}
        : {
            closes: {
              id: `${commandId}:${subjectId}`,
              claimId: closes,
              people: [
                speaker,
                ...company.people.filter((person) => !sameSpeaker(person, speaker)),
              ].map(({ principalId, personaId }) => ({ principalId, personaId })),
              games: [...company.games],
              ...(company.everyone ? { everyone: true as const } : {}),
            },
          }),
      ...(truth && shut.length > 0 ? { opens: shut.map((one) => one.id) } : {}),
    };
  });
  return unknown.size > 0 || answers.includes(undefined) ? undefined : (answers as StanceAnswer[]);
}

/** The state after an answer, from its record alone. */
export function applyAnswers(
  { ended, closed }: StancesState = { ended: [], closed: [] },
  { actorId, answers }: StancesAnswered,
): StancesState {
  const opened = new Set(answers.flatMap(({ opens }) => opens ?? []));
  return {
    ended: [
      ...ended,
      ...answers.flatMap(({ subjectId, ends }) => (ends ? [{ actorId, subjectId, ...ends }] : [])),
    ],
    closed: [
      ...closed.filter((one) => !opened.has(one.id)),
      ...answers.flatMap(({ subjectId, closes }) =>
        closes ? [{ actorId, subjectId, ...closes }] : [],
      ),
    ].slice(-MAX_CLOSED_SUBJECTS),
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

/** The first of `values` that an earlier one repeats. */
const repeated = (values: readonly string[]) =>
  values.findIndex((value, index) => values.indexOf(value) < index);

export function validateStancesPolicy(value: unknown): asserts value is StancesPolicy {
  const root = "policy.stances";
  parse(policySchema, value, root);
  const policy = value as StancesPolicy;
  const refuse = (path: string, message: string): never => {
    throw new DomainValidationError(`${root}.${path}`, message);
  };
  const distinct = (values: readonly string[], path: string, member = "") => {
    const at = repeated(values);
    if (at >= 0) refuse(`${path}[${at}]${member}`, "named twice");
  };
  distinct(
    policy.subjects.map((one) => one.id),
    "subjects",
    ".id",
  );
  const claimIds = new Set<string>();
  for (const [s, { asked, facts }] of policy.subjects.entries()) {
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
        refuse(here, "exactly one claim of a fact is true");
      const wordings = new Set<string>();
      for (const [c, one] of claims.entries()) {
        if (claimIds.has(one.id)) refuse(`${here}[${c}].id`, "named twice");
        claimIds.add(one.id);
        for (const [w, wording] of one.heard.entries()) {
          const key = tokensOf(wording).join(" ");
          if (wordings.has(key))
            refuse(`${here}[${c}].heard[${w}]`, "one wording claims two things of one fact");
          wordings.add(key);
        }
      }
    }
  }
  distinct(
    policy.characters.map((one) => one.actorId),
    "characters",
    ".actorId",
  );
  for (const [index, character] of policy.characters.entries())
    checkCharacter(policy, character, `characters[${index}]`, distinct, refuse);
}

function checkCharacter(
  policy: StancesPolicy,
  { believes, subjects }: StanceCharacter,
  at: string,
  distinct: (values: readonly string[], path: string, member?: string) => void,
  refuse: (path: string, message: string) => never,
): void {
  const facts = policy.subjects.flatMap((one) => one.facts);
  const factOf = (claimId: string) =>
    facts.find(({ claims }) => claims.some((one) => one.id === claimId));
  const claimOf = (claimId: string) => factOf(claimId)?.claims.find((one) => one.id === claimId);
  for (const [b, claimId] of believes.entries()) {
    if (factOf(claimId) === undefined) refuse(`${at}.believes[${b}]`, "unknown claim");
    if (believes.slice(0, b).some((other) => factOf(other) === factOf(claimId)))
      refuse(`${at}.believes[${b}]`, "believes two claims of one fact");
  }
  distinct(
    subjects.map(({ subject: subjectId }) => subjectId),
    `${at}.subjects`,
    ".subject",
  );
  for (const [t, treatment] of subjects.entries()) {
    const here = `${at}.subjects[${t}]`;
    const declared = policy.subjects.find((one) => one.id === treatment.subject);
    if (declared === undefined) return refuse(`${here}.subject`, "unknown subject");
    /** No line may claim what its speaker does not believe, but a lie its one false claim. */
    const honest = (line: string, field: string, lie?: string) => {
      const wrong = claimsIn(policy, line).find(
        (one) => one.id !== lie && !believes.includes(one.id),
      );
      if (wrong !== undefined)
        refuse(
          `${here}.${field}`,
          `claims "${wrong.id}", which the character does not believe at the start`,
        );
    };
    honest(treatment.tell, "tell");
    honest(treatment.closed, "closed");
    if (treatment.stance === "tell") continue;
    if (treatment.stance === "dodge")
      for (const [s, claimId] of treatment.states.entries()) {
        if (!believes.includes(claimId))
          refuse(
            `${here}.states[${s}]`,
            "a dodge says only what the character believes at the start",
          );
        if (!claimOf(claimId)?.true)
          refuse(`${here}.states[${s}]`, "a dodge says only what is true");
      }
    if (treatment.stance === "dodge")
      for (const one of claimsIn(policy, treatment.line))
        if (!one.true) refuse(`${here}.line`, "a dodge says only what is true");
    if (treatment.stance === "lie") {
      const fact = declared.facts.find(({ claims }) =>
        claims.some((one) => one.id === treatment.claim),
      );
      if (fact === undefined) refuse(`${here}.claim`, "a lie is one claim about its subject");
      if (claimOf(treatment.claim)?.true) refuse(`${here}.claim`, "a lie claims something false");
      if (
        believes.includes(treatment.claim) ||
        !fact!.claims.some((one) => believes.includes(one.id))
      )
        refuse(`${here}.claim`, "a lie is against what the character believes");
    }
    honest(treatment.line, "line", treatment.stance === "lie" ? treatment.claim : undefined);
    const { heard } = treatment.ends;
    if (heard === "any") continue;
    distinct(heard, `${here}.ends.heard`);
    for (const [h, claimId] of heard.entries())
      if (
        !claimOf(claimId)?.true ||
        !declared.facts.some(({ claims }) => claims.some((one) => one.id === claimId))
      )
        refuse(`${here}.ends.heard[${h}]`, "only a true claim about the subject ends a stance");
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
