// package-export: *

import type {
  EventId,
  ObjectId,
  PrincipalId,
  SimTimeMs,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { SPATIAL_MAX_TIME } from "./spatial/parse.js";
import type { WorldEntity } from "./world.js";

/** Who holds a thing: a visitor, by the persona they use, or a character. */
export type Holder =
  | { readonly kind: "persona"; readonly personaId: WorldPersonaId }
  | { readonly kind: "character"; readonly objectId: ObjectId };

/** Keep the first placement, even when a resident moves a thing before a visitor does. */
export function carriedFrom(
  thing: WorldEntity,
  holder?: Holder,
  containerId?: ObjectId,
): NonNullable<WorldEntity["carriage"]> {
  const { gift: _gift, ...home } = thing.carriage ?? {
    spaceId: thing.spaceId,
    pose: thing.pose,
    ...(containerId && { containerId }),
  };
  if (holder?.kind === "persona") return { ...home, last: holder.personaId };
  if (holder?.kind !== "character" || home.residents?.includes(holder.objectId)) return home;
  return { ...home, residents: [...(home.residents ?? []), holder.objectId] };
}

/** The visitor a body is of: one member of the world, using one persona. */
export interface VisitorIdentity {
  readonly principalId: PrincipalId;
  readonly worldMembershipId: WorldMembershipId;
  readonly personaId: WorldPersonaId;
}

/** A way a visitor has gone, once however often they went it. */
export interface VisitorCrossing {
  readonly fromSpaceId: SpaceId;
  readonly spaceId: SpaceId;
  readonly exit: string;
}

/**
 * A visitor as the world holds them: where they stand and what they found. What they hold is a fact
 * of each thing held (`WorldEntity.heldBy`). What they found is theirs alone: no other visitor's read
 * may show it.
 */
export interface VisitorBody extends VisitorIdentity {
  /** Once-only payment travels with the person. Timed postings belong to this place. */
  readonly stallPaidOnce?: true;
  readonly stallTerm?: { readonly until: bigint; readonly posted: boolean };
  /** Chosen on first join, local to this world. */
  readonly playerName?: string;
  readonly activity?: {
    readonly roles: readonly string[];
    readonly days: number;
    readonly lastAt?: bigint;
    readonly lastDay?: bigint;
    readonly counts: readonly { readonly act: string; readonly count: number }[];
  };
  readonly needs?: PlayerNeeds;
  /** Private to this membership and placement, never shared through the persona. */
  readonly harmAgreement?: {
    readonly terms: string;
    readonly away: boolean;
    readonly cause: EventId;
  };
  /** What they know and how tired they are: `PersonFacts`, shared by all who use the persona. */
  readonly knowHow?: readonly string[];
  readonly lessons?: readonly z.infer<typeof lesson>[];
  readonly tiredUntil?: SimTimeMs;
  /** The declaring event. Only an out-of-play body needs its room saved for return. */
  readonly steppedOut?: {
    readonly cause: EventId;
    readonly mode: "live" | "out" | "follow";
    readonly returnTo?: SpaceId;
    readonly declaredBy?: WorldPersonaId;
  };
  /** Null while out of play or once they left the world, until they join again. */
  readonly spaceId: SpaceId | null;
  /** What screens this body from sight until it moves. */
  readonly coverId?: ObjectId;
  /** The event that last placed them, or said they left; the journal is asked by it whether they may still visit. */
  readonly placedBy: EventId;
  /** Among bodies of one persona, the highest is the one that moved last. */
  readonly turn: number;
  /** Actual changes of room, including repeated journeys and involuntary moves. Absent until the first move. */
  readonly moves?: number;
  /** Hidden things they found, in the order found. */
  readonly discoveries: readonly ObjectId[];
  /** The subset found by feeling around, even when another sense could have found them. */
  readonly touchFinds?: readonly ObjectId[];
  /** Ordinary things felt, or put down, in the room they are in. Leaving it forgets them. */
  readonly felt?: readonly ObjectId[];
  /** The last instruction, or why it ended. */
  readonly standing?: StandingAct;
  /** Local views in first-entry order. */
  readonly places?: readonly VisitedPlace[];
  /** Ways they went, in the order first gone. */
  readonly crossings: readonly VisitorCrossing[];
}

const id = z.string().min(1);

/** Controls, fresh held words and actions that always need confirmation cannot run unattended. */
export function ordinaryWorkKind(kind: string) {
  return ![
    "stand",
    "join",
    "leave",
    "referee",
    "bring",
    "withdraw",
    "write",
    "tear",
    "amount-clash",
  ].includes(kind);
}

const standingTime = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((t) => t.length < 19 || t <= SPATIAL_MAX_TIME.toString());

// Visitor families decode their own operands. Keep their recursive JSON type
// out of the world event path types.
const operand: z.ZodType<unknown> = z.json();
export const standingInstruction = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("lift"),
    personaId: id.max(512),
    objectId: id.max(512).refine((value) => value.trim() === value),
  }),
  z.strictObject({ kind: z.literal("follow"), personaId: id.max(512) }),
  z.strictObject({ kind: z.literal("task"), task: z.enum(["listen", "touch"]) }),
  z.strictObject({
    kind: z.literal("until"),
    time: standingTime,
  }),
  z.strictObject({
    kind: z.literal("work"),
    type: z.string().regex(/^visitor\.[a-z-]+$/),
    payload: z.record(z.string(), operand),
    count: z.number().int().positive().optional(),
    until: standingTime.optional(),
  }),
  z.strictObject({ kind: z.literal("wait"), perception: z.enum(["arrival", "sound"]) }),
  z.strictObject({ kind: z.literal("stop") }),
]);
export type StandingInstruction = z.infer<typeof standingInstruction>;
export const standingAct = z.union([
  z
    .strictObject({
      cause: id,
      instruction: standingInstruction,
      due: standingTime.optional(),
      leader: id.optional(),
    })
    .refine((act) => (act.instruction.kind === "work") === (act.due !== undefined)),
  z.strictObject({ cause: id, ended: id, by: id }),
]);
export type StandingAct = z.infer<typeof standingAct>;

export const holderSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("persona"), personaId: id }).readonly(),
  z.strictObject({ kind: z.literal("character"), objectId: id }).readonly(),
]);

const learningSource = z.enum(["shown", "read", "told", "worked-out"]);
const lesson = z
  .strictObject({
    id,
    source: learningSource,
    teacher: holderSchema.optional(),
    objectId: id.optional(),
  })
  .readonly();
export type LearningSource = z.infer<typeof learningSource>;
export const knowHowSchema = z
  .array(id)
  .min(1)
  .refine((ids) => ids.every((one, at) => at === 0 || ids[at - 1]! < one));
export const tiredUntilSchema = z.bigint().min(0n);

const points = z.int().min(0).max(10000);
const remainder = z.bigint().nonnegative();
const crossing = z
  .strictObject({
    entered: z.boolean(),
    at: z.bigint().min(0n).max(SPATIAL_MAX_TIME),
  })
  .optional();
const vitals = z.strictObject({
  hunger: points,
  hungerRemainder: remainder,
  thirst: points,
  thirstRemainder: remainder,
  wetness: points,
  wetnessRemainder: remainder,
  health: points,
  healthRemainder: remainder,
  integratedAt: z.bigint().min(0n).max(SPATIAL_MAX_TIME),
  illness: id.optional(),
  illnessSigns: z
    .array(z.enum(["hungry", "thirsty", "wet"]))
    .min(1)
    .max(3)
    .readonly()
    .optional(),
  thresholds: z
    .strictObject({
      hungry: crossing,
      thirsty: crossing,
      wet: crossing,
      uncomfortable: crossing,
      cold: crossing,
      ill: crossing,
      hurt: crossing,
      critical: crossing,
      fatal: crossing,
    })
    .optional(),
  exposureMs: z.int().positive().optional(),
});

const playerNeedsSchema = vitals
  .extend({
    worn: z
      .array(id)
      .refine((ids) => ids.every((one, i) => !i || ids[i - 1]! < one))
      .readonly(),
    injury: z
      .strictObject({
        cause: id,
        lasting: z.boolean(),
        sign: z.enum(["impact", "immersion"]).optional(),
      })
      .optional(),
    treatedBy: id.optional(),
    diedBy: id.optional(),
  })
  .refine((n) => !n.diedBy || n.health === 0);

export type PlayerNeeds = Readonly<z.infer<typeof playerNeedsSchema>>;

export function clearExposure(needs: PlayerNeeds): PlayerNeeds {
  if (needs.exposureMs === undefined) return needs;
  const { exposureMs, ...rest } = needs;
  return rest;
}

/** Only the time-dependent fields, in the order of the participating bodies. */
export type PlayerVitals = Readonly<z.infer<typeof vitals>>;

export function elapsedVitals(bodies: readonly VisitorBody[]): PlayerVitals[] {
  return bodies.flatMap(({ spaceId, needs }) => {
    if (!spaceId || !needs || needs.diedBy) return [];
    const { worn, injury, treatedBy, diedBy, ...values } = needs;
    return [values];
  });
}

export function applyVitals(
  bodies: readonly VisitorBody[],
  values: readonly PlayerVitals[],
  from: bigint,
  to: bigint,
) {
  if (!Array.isArray(values) || !values.length || from >= to)
    throw new DomainValidationError("event.playerVitals", "invalid elapsed interval");
  let index = 0;
  const visitors = bodies.map((body) => {
    const { needs, spaceId } = body;
    if (!spaceId || !needs || needs.diedBy) return body;
    const row = vitals.safeParse(values[index++]);
    if (
      !row.success ||
      row.data.integratedAt !== to ||
      needs.integratedAt !== from ||
      (needs.illness && row.data.illness !== needs.illness)
    )
      throw new DomainValidationError("event.playerVitals", "invalid elapsed needs");
    return { ...body, needs: { ...needs, ...row.data } };
  });
  if (index !== values.length)
    throw new DomainValidationError("event.playerVitals", "invalid elapsed bodies");
  return visitors;
}

/** Compare a world's public labels as a player might type them. */
export function visitorNameKey(text: string) {
  return text
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/^(?:a|an|the) /u, "");
}

/** A short, single-line label for use in scene captions. */
export const PLAYER_NAME_LIMIT = 64;
export const playerNameSchema = z
  .string()
  .max(PLAYER_NAME_LIMIT)
  .refine((text) => text.isWellFormed())
  .refine((text) => !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(text))
  .transform((text) => text.trim().replace(/\s+/gu, " "))
  .refine((text) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(text));

export function guestLabel(personaId: string) {
  const guest = /^persona-guest-([0-9a-f]{6})/u.exec(personaId)?.[1];
  return guest && `Guest ${guest}`;
}

/** The last local observation. Exit targets stay private until both places are known. */
export const visitedPlace = z.strictObject({
  spaceId: id,
  name: id,
  proper: z.literal(true).optional(),
  article: z.string().optional(),
  light: z.enum(["dark", "illuminated", "ambient"]),
  exits: z.array(z.strictObject({ name: id, to: id })),
});
export type VisitedPlace = z.infer<typeof visitedPlace>;

/** Replace a local view without changing first-visit order. */
export function rememberedPlaces(body: VisitorBody | undefined, views?: readonly VisitedPlace[]) {
  const places = new Map(body?.places?.map((place) => [place.spaceId, place]));
  for (const place of views ?? []) places.set(place.spaceId, place);
  return places.size ? { places: [...places.values()] } : {};
}

export const visitorActivityFact = z.strictObject({
  action: z.literal("activity"),
  principalId: id,
  worldMembershipId: id,
  personaId: id,
  roles: z.array(id),
  completed: z
    .strictObject({
      at: z.string().regex(/^[0-9]+$/),
      day: z
        .string()
        .regex(/^[0-9]+$/)
        .optional(),
      acts: z.array(id),
    })
    .optional(),
});

export type VisitorActivityFact = z.infer<typeof visitorActivityFact>;

const visitorBodySchema = z.strictObject({
  principalId: id,
  worldMembershipId: id,
  personaId: id,
  spaceId: id.nullable(),
  placedBy: id,
  playerName: playerNameSchema.optional(),
  activity: z
    .strictObject({
      roles: z.array(id),
      days: z.int().nonnegative(),
      lastAt: z.bigint().nonnegative().optional(),
      lastDay: z.bigint().nonnegative().optional(),
      counts: z.array(z.strictObject({ act: id, count: z.int().positive() })),
    })
    .optional(),
  stallPaidOnce: z.literal(true).optional(),
  stallTerm: z.strictObject({ until: z.bigint().positive(), posted: z.boolean() }).optional(),
  coverId: id.optional(),
  steppedOut: z
    .strictObject({
      cause: id,
      mode: z.enum(["live", "out", "follow"]),
      returnTo: id.optional(),
      declaredBy: id.optional(),
    })
    .optional(),
  standing: standingAct.optional(),
  turn: z.number().int().positive(),
  moves: z.number().int().positive().optional(),
  touchFinds: z
    .array(id)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  felt: z
    .array(id)
    .nonempty()
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  discoveries: z.array(id).refine((ids) => new Set(ids).size === ids.length),
  places: z.array(visitedPlace).optional(),
  crossings: z.array(z.strictObject({ fromSpaceId: id, spaceId: id, exit: id })),
  knowHow: knowHowSchema.optional(),
  lessons: z.array(lesson).optional(),
  tiredUntil: tiredUntilSchema.optional(),
  needs: playerNeedsSchema.optional(),
  harmAgreement: z
    .strictObject({ terms: z.string().regex(/^[a-f0-9]{64}$/u), away: z.boolean(), cause: id })
    .optional(),
});

/** The key of a visitor's row, exact for any three ids. */
export const visitorKey = (visitor: VisitorIdentity): string =>
  JSON.stringify([visitor.principalId, visitor.worldMembershipId, visitor.personaId]);

export function validateVisitorBody(body: VisitorBody): void {
  if (!visitorBodySchema.safeParse(body).success)
    throw new DomainValidationError("state.visitors", "invalid visitor");
  const known = body.touchFinds && new Set(body.discoveries);
  if (
    body.touchFinds?.some((id) => !known?.has(id)) ||
    (body.lessons !== undefined &&
      (new Set(body.lessons.map(({ id }) => id)).size !== body.lessons.length ||
        body.lessons.some(({ id }) => !body.knowHow?.includes(id)))) ||
    (body.coverId !== undefined && body.spaceId === null) ||
    (body.steppedOut &&
      (body.steppedOut.mode === "out"
        ? !body.steppedOut.returnTo || body.spaceId !== null || body.standing !== undefined
        : body.steppedOut.returnTo !== undefined || body.spaceId === null))
  )
    throw new DomainValidationError("state.visitors", "invalid visitor");
}

/** One body to a visitor, in the order of their keys. */
export function validateVisitorOrder(visitors: readonly VisitorBody[]): void {
  let last: string | undefined;
  for (const body of visitors) {
    const key = visitorKey(body);
    if (last !== undefined && last >= key)
      throw new DomainValidationError("state.visitors", "must be in ascending key order");
    last = key;
  }
}
