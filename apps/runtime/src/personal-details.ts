import {
  ABUSE_REASONS,
  type AbuseKind,
  ALWAYS_REFUSED_PERSONAL_DETAILS,
  CONFIRMABLE_PERSONAL_DETAILS,
  judgePersonalDetails,
  PERSONAL_DETAIL_KINDS,
  type PersonalDetailKind,
  type PersonalDetailsJudgement,
  type PersonalDetailsPolicy,
  personalDetailsVerdict,
  SHADOW_NO_CALL,
  type ShadowDecider,
  type ShadowUsage,
} from "@clockgrove/application";
import {
  type PrincipalId,
  USAGE_REFUSAL_CAUSES,
  type UsageRefusalCause,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { jwtVerify, SignJWT } from "jose";
import { now, nowDate } from "./clock.js";
import type { CrisisReferralWorldPolicy } from "./crisis-referral.js";
import type { ModelPlayer } from "./model-players.js";
import type { RuntimeScope } from "./types.js";
import type { SpaceAdmissionGrant, SpendAdmission } from "./usage-admission.js";

/** The longest heard text waits for the judge; a later answer leaves it unjudged. */
export const PERSONAL_DETAILS_DEADLINE_MS = 3000;
/** The request header a resend carries its confirmation or correction ticket in. */
export const PERSONAL_DETAILS_HEADER = "X-Clockgrove-Personal-Details";
export const PERSONAL_DETAILS_TICKET_SECONDS = 600;

/** The world's own names and places, and whether the space is open to strangers. */
export interface PersonalDetailsSpace {
  readonly crisis?: CrisisReferralWorldPolicy | undefined;
  readonly names: readonly string[];
  readonly places: readonly string[];
  readonly open: boolean;
  /** A branch timeline (its stored kind), whose live provider bindings are withheld: not judged. */
  readonly branch?: boolean;
}

/** The caller the text is judged for: the runtime's trusted context. */
type PersonalDetailsCaller = { readonly principalId: string };

/** The personal-details door (issue 1889); absent, nothing is judged. */
export interface PersonalDetailsPort<Caller extends PersonalDetailsCaller = TrustedContext> {
  /** Read as the caller. */
  world(scope: RuntimeScope, context: Caller): Promise<PersonalDetailsSpace>;
  /**
   * Whether text in this timeline may be judged: false with models off for this check, that is
   * without the world gateway's key or a configured judge. A branch timeline is known only from
   * `world`, which reads its stored kind.
   */
  judges(scope: RuntimeScope): boolean;
  /**
   * Usage admission for one judge call, per space (source `personal_details`). Asked only when the
   * call is about to be made; a refusal, or an admission that throws, leaves the text unjudged.
   * `granted` is the space's own answer when the act's one question already asked for it.
   */
  admit(
    scope: RuntimeScope,
    context: Caller,
    call: string,
    granted?: SpaceAdmissionGrant,
  ): Promise<SpendAdmission>;
  /** Releases the hold of a call the act's question admitted, and that was never to be made. */
  release?(scope: RuntimeScope, principalId: PrincipalId, call: string): void;
  /**
   * Holds what is written beside an answer (accounting, settlement) until the returned function is
   * called, so that an act on its way to its place opens no connection for it.
   */
  defer?(): () => void | Promise<void>;
  /**
   * Settles an admitted call once: releases its hold and adds what it used to the space's budget
   * tallies (no usage event). A call admission let through but never made settles `SHADOW_NO_CALL`.
   */
  settle?(
    scope: RuntimeScope,
    context: Caller,
    call: string,
    usage: ShadowUsage,
    costMicrousd: number | null,
  ): void;
  /** Counts a judge call admission did not let through, by its closed cause. */
  count?(scope: RuntimeScope, cause: UsageRefusalCause): void;
  /** The judge for this caller; undefined when models are on but no judge is configured. */
  decider(
    scope: RuntimeScope,
    context: Caller,
    players?: readonly ModelPlayer[],
  ): ShadowDecider | undefined;
  readonly policy: PersonalDetailsPolicy | undefined;
  /** The world lets the confirmable kinds through (`PERSONAL_DETAILS=opt-out`). */
  readonly optOut: boolean;
  readonly allowSwearing?: boolean;
  dispute?(scope: RuntimeScope, context: Caller, kind: AbuseKind, id: string): Promise<void>;
  /** Signs confirmation and correction tickets. */
  readonly secret: string;
  /** Queue observation and unused-grant cleanup together behind a play answer. */
  deferObservation?(work: () => Promise<void>): boolean;
  /** Starts background work and keeps it alive after the response (the Worker's `waitUntil`). */
  readonly retain?: (start: () => Promise<unknown>) => unknown;
}

const CONFIRM_REASON =
  "That looks like a real phone number, home address, email or full name. Send it again to confirm you mean to share it with the players here.";
const ALWAYS_REASON =
  "That looks like a real password or ID number, so nothing was sent or kept. Leave it out and try again.";
const OPEN_REASON =
  "That looks like a real phone number, home address, email or full name, and strangers can see this space, so nothing was sent or kept. Leave it out and try again.";
const UNAVAILABLE_REASON =
  "The check for personal details did not answer, so nothing was sent or kept. Try again in a moment.";
/** A mode, a budget or the hook keeps refusing, so trying again soon would not help. */
const WITHHELD_REASON =
  "This world isn't checking new words right now, so nothing was sent or kept. Acts without words of your own still work.";

export type PersonalDetailsAnswer =
  | {
      readonly status: 422;
      readonly body: {
        readonly error: "abuse";
        readonly outcome: "refused";
        readonly kinds: readonly AbuseKind[];
        readonly correction: string;
        readonly reason: string;
      };
      readonly allowResident: boolean;
      readonly residentHold?: () => Promise<PersonalDetailsAnswer>;
      readonly disputed: boolean;
    }
  | {
      readonly status: 422;
      readonly body: {
        readonly error: "personal-details";
        readonly outcome: "refused" | "confirm";
        readonly kinds: readonly PersonalDetailKind[];
        readonly reason: string;
        readonly confirmation?: string;
        readonly correction: string;
      };
    }
  | {
      readonly status: 503;
      readonly body: { readonly error: "personal-details-unavailable"; readonly reason: string };
      /** The world's usage budget refused the judge's call (never in the body). */
      readonly spent?: true;
    };

/** What the act's one question already read and admitted for the judge (issue 2051). */
export interface PreparedJudgement {
  readonly branch?: boolean;
  readonly watchedEntry: boolean;
  readonly revision?: bigint;
  readonly players?: readonly ModelPlayer[];
  readonly call: string;
  /** Throws when the world could not be read, as `PersonalDetailsPort.world` does. */
  readonly world: () => PersonalDetailsSpace;
  /** Absent, the space was not asked or did not answer, and is asked now. */
  readonly admission?: SpaceAdmissionGrant;
  /** Set once the door settles the call itself; until then an admitted call is still to release. */
  taken?: true;
}

interface Door<Caller extends PersonalDetailsCaller = TrustedContext> {
  readonly port: PersonalDetailsPort<Caller> | undefined;
  readonly texts: readonly string[];
  readonly scope: RuntimeScope;
  readonly context: Caller;
  readonly ticket: string | null;
  readonly prepared?: PreparedJudgement;
  readonly audience?: "open" | "private" | "solo";
}

/** Whether this request's text is judged at all: a bound door, models on, some text. */
export function personalDetailsJudged<Caller extends PersonalDetailsCaller = TrustedContext>(
  port: PersonalDetailsPort<Caller> | undefined,
  scope: RuntimeScope,
  texts: readonly string[],
): port is PersonalDetailsPort<Caller> {
  return port !== undefined && texts.some((text) => text.trim() !== "") && port.judges(scope);
}

interface Judge<Caller extends PersonalDetailsCaller> {
  readonly port: PersonalDetailsPort<Caller>;
  readonly policy: PersonalDetailsPolicy;
  readonly decider: ShadowDecider;
}

/** The judge and its policy, or undefined when models are on but no judge can be reached. */
function bound<Caller extends PersonalDetailsCaller>(
  port: PersonalDetailsPort<Caller>,
  door: Pick<Door<Caller>, "scope" | "context" | "prepared">,
): Judge<Caller> | undefined {
  if (port.policy === undefined) return undefined;
  const decider = port.decider(door.scope, door.context, door.prepared?.players);
  return decider === undefined ? undefined : { port, policy: port.policy, decider };
}

/** Text on a branch timeline: models are off there, so nothing is judged and it goes ahead. */
const OFF = "off";

/** A refusal's closed cause: a hook's `usage_admission_refused:<reason>` keeps its prefix. */
function unadmittedCause(cause: string): UsageRefusalCause {
  const head = cause.split(":")[0];
  return USAGE_REFUSAL_CAUSES.find((known) => known === head) ?? "usage_admission_unavailable";
}

/** The refusals that mean the world's usage budget is spent. */
const SPENT_CAUSES: readonly UsageRefusalCause[] = [
  "usage_budget_exhausted",
  "preview_model_budget_exhausted",
];

/** One judge call's progress against its deadline. */
interface Attempt {
  readonly call: string;
  /** The deadline has passed: the text was answered without this judgement. */
  late: boolean;
  /** Admission was asked and has not answered. */
  asking: boolean;
  /** A refusal was counted; each attempt counts at most one. */
  counted: boolean;
  /** The world itself refused the call: its mode, a budget or its admission hook. */
  withheld: boolean;
  /** Admission refused the call for a spent budget. */
  spent?: boolean;
}

function countUnadmitted<Caller extends PersonalDetailsCaller>(
  door: Pick<Door<Caller>, "scope">,
  port: PersonalDetailsPort<Caller>,
  attempt: Attempt,
  cause: UsageRefusalCause,
) {
  if (attempt.counted) return;
  attempt.counted = true;
  try {
    port.count?.(door.scope, cause);
  } catch {
    // A lost count changes nothing.
  }
}

function settle<Caller extends PersonalDetailsCaller>(
  door: Pick<Door<Caller>, "scope" | "context">,
  port: PersonalDetailsPort<Caller>,
  attempt: Attempt,
  usage: ShadowUsage,
  costMicrousd: number | null,
) {
  try {
    port.settle?.(door.scope, door.context, attempt.call, usage, costMicrousd);
  } catch {
    // An unsettled hold expires; the budget then misses this call's usage.
  }
}

/**
 * Whether the judge call may be made; a refusal is counted and leaves the text unjudged. An answer
 * after the deadline never lets the call through: the deadline counted it as unavailable, and an
 * admitted hold is released.
 */
async function admitted<Caller extends PersonalDetailsCaller>(
  door: Pick<Door<Caller>, "scope" | "context" | "prepared">,
  port: PersonalDetailsPort<Caller>,
  attempt: Attempt,
) {
  attempt.asking = true;
  if (door.prepared !== undefined) door.prepared.taken = true;
  const admission = await port
    .admit(door.scope, door.context, attempt.call, door.prepared?.admission)
    .catch((): SpendAdmission => ({ admitted: false, cause: "usage_admission_unavailable" }));
  attempt.asking = false;
  // A refusal may follow the database's admission (the hook's), so its hold is released too.
  if (!admission.admitted || attempt.late) settle(door, port, attempt, SHADOW_NO_CALL, 0);
  if (attempt.late) return false;
  if (admission.admitted) return true;
  const cause = unadmittedCause(admission.cause);
  attempt.withheld = cause !== "usage_admission_unavailable";
  attempt.spent = SPENT_CAUSES.includes(cause);
  countUnadmitted(door, port, attempt, cause);
  return false;
}

const newCall = () => `personal-details:${crypto.randomUUID()}`;

const newAttempt = (call = newCall()): Attempt => ({
  call,
  late: false,
  withheld: false,
  asking: false,
  counted: false,
});

async function judged<Caller extends PersonalDetailsCaller>(
  door: Pick<Door<Caller>, "scope" | "context" | "prepared">,
  judge: Judge<Caller>,
  message: string,
  attempt: Attempt,
): Promise<(PersonalDetailsJudgement & { readonly open: boolean }) | typeof OFF | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const judgement = async () => {
    const world = door.prepared?.world() ?? (await judge.port.world(door.scope, door.context));
    if (world.branch === true) return OFF;
    if (attempt.late || !(await admitted(door, judge.port, attempt))) return undefined;
    const answer = await judgePersonalDetails({
      text: message,
      world: { names: world.names, places: world.places },
      policy: judge.policy,
      decider: judge.decider,
      callId: attempt.call,
      // A world that opted out is never asked about the confirmable kinds.
      kinds: judge.port.optOut ? ALWAYS_REFUSED_PERSONAL_DETAILS : PERSONAL_DETAIL_KINDS,
    });
    settle(door, judge.port, attempt, answer.usage, answer.costMicrousd);
    return { ...answer, open: world.open };
  };
  const pending = judgement().catch(() => undefined);
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          attempt.late = true;
          // A late admission or model answer still has a reservation to settle.
          judge.port.retain?.(() => pending);
          // An admission still outstanding at the deadline is counted as unavailable, once.
          if (attempt.asking)
            countUnadmitted(door, judge.port, attempt, "usage_admission_unavailable");
          resolve(undefined);
        }, PERSONAL_DETAILS_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const UNAVAILABLE: Extract<PersonalDetailsAnswer, { status: 503 }> = {
  status: 503,
  body: { error: "personal-details-unavailable", reason: UNAVAILABLE_REASON },
};

const subjectOf = async (
  { tenantId, worldId }: RuntimeScope,
  principalId: string,
  message: string,
): Promise<TicketSubject> => ({ tenantId, worldId, principalId, text: await sha256(message) });

/**
 * The judge call the door will make for this text, named before the act asks its one question so
 * that the question reads and admits for it; undefined when the door will make none.
 */
export async function personalDetailsCall({
  port,
  texts,
  scope,
  principalId,
  ticket,
}: Pick<Door, "port" | "texts" | "scope" | "ticket"> & {
  readonly principalId: string;
}): Promise<string | undefined> {
  if (!personalDetailsJudged(port, scope, texts) || port.policy === undefined) return undefined;
  const subject = await subjectOf(scope, principalId, texts.join("\n"));
  const prior = await readTicket(port.secret, ticket, subject);
  return prior?.action === "confirm" || prior?.dispute ? undefined : newCall();
}

/**
 * The door for text others will hear: undefined lets it go ahead, otherwise the refusal, the
 * confirmation request or the unavailable answer. No answer echoes the text or the detail. With
 * models on, a judge that is not configured, fails or is late holds the text.
 */
export async function personalDetailsDoor<Caller extends PersonalDetailsCaller = TrustedContext>(
  door: Door<Caller>,
): Promise<PersonalDetailsAnswer | undefined> {
  const { port } = door;
  if (!personalDetailsJudged(port, door.scope, door.texts)) return undefined;
  const message = door.texts.join("\n");
  const subject = {
    ...(await subjectOf(door.scope, door.context.principalId, message)),
    ...(door.audience && { audience: door.audience }),
  };
  const ticket = await readTicket(port.secret, door.ticket, subject);
  if (ticket?.dispute) {
    const { kind, id } = ticket.dispute;
    if (!port.dispute) return UNAVAILABLE;
    await port.dispute(door.scope, door.context, kind, id);
    return abuseAnswer(kind, door.ticket!, false, true);
  }
  if (ticket?.action === "confirm") {
    // Confirmation clears only the personal detail. The locked scene must still exclude players.
    if (ticket.playerBlock) return playerHold(port.secret, subject, ticket.playerBlock);
    return undefined;
  }
  // A correction reverses the kinds it names. The other kinds the earlier judgement found stay
  // found, whatever this new call says: any other hit in the same text still counts.
  const corrected = ticket?.action === "correct" ? ticket.kinds : [];
  const kept = ticket?.action === "correct" ? ticket.rest : [];
  if (ticket?.action === "correct")
    console.info(
      JSON.stringify({
        event: "personal-details-corrected",
        tenantId: subject.tenantId,
        worldId: subject.worldId,
        principalId: subject.principalId,
        kinds: corrected,
      }),
    );
  const judge = bound(port, door);
  if (judge === undefined) return door.audience === "solo" ? undefined : UNAVAILABLE;
  const attempt = newAttempt(door.prepared?.call);
  const judgement = await judged(door, judge, message, attempt);
  if (judgement === OFF) return undefined;
  const found = PERSONAL_DETAIL_KINDS.filter(
    (kind) =>
      !corrected.includes(kind) && ((judgement?.kinds ?? []).includes(kind) || kept.includes(kind)),
  );
  const verdict = personalDetailsVerdict({
    status: judgement?.status ?? "unjudged",
    kinds: found,
    space: door.audience === "open" || judgement?.open === true ? "open" : "invited",
    optOut: port.optOut,
    confirmed: false,
  });
  const privateOnly = door.audience === "private" || door.audience === "solo";
  const kind =
    judgement?.abuse?.find(
      (k) => k === "sexual_minors" || (!privateOnly && (k !== "swearing" || !port.allowSwearing)),
    ) ?? ticket?.playerBlock;
  if (kind && (kind === "sexual_minors" || verdict.outcome === "allow"))
    return playerHold(port.secret, subject, kind);
  if (judgement?.flagged || (door.audience === "solo" && found.length))
    console.info(
      JSON.stringify({
        event: judgement?.flagged ? "moderation-flagged" : "personal-details-seen",
        tenantId: subject.tenantId,
        worldId: subject.worldId,
        principalId: subject.principalId,
        kinds: found,
      }),
    );
  if (door.audience === "solo" || verdict.outcome === "allow") return undefined;
  if (verdict.outcome === "unjudged")
    return attempt.withheld && !attempt.late
      ? {
          status: 503,
          body: { error: "personal-details-unavailable", reason: WITHHELD_REASON },
          ...(attempt.spent && { spent: true as const }),
        }
      : UNAVAILABLE;
  const detailHold = async (): Promise<PersonalDetailsAnswer> => {
    const { kinds } = verdict;
    // Every kind found goes in the ticket: those it corrects, and the rest, kept for the resend.
    const correction = await signTicket(port.secret, {
      ...subject,
      ...(kind && { playerBlock: kind }),
      action: "correct",
      kinds: [...corrected, ...kinds],
      rest: found.filter((kind) => !kinds.includes(kind)),
    });
    if (verdict.outcome === "confirm")
      return {
        status: 422,
        body: {
          error: "personal-details",
          outcome: "confirm",
          kinds,
          reason: CONFIRM_REASON,
          confirmation: await signTicket(port.secret, {
            ...subject,
            ...(kind && { playerBlock: kind }),
            action: "confirm",
            kinds,
            rest: [],
          }),
          correction,
        },
      };
    const always = kinds.some((kind) => ALWAYS_REFUSED_PERSONAL_DETAILS.includes(kind));
    return {
      status: 422,
      body: {
        error: "personal-details",
        outcome: "refused",
        kinds,
        reason: always ? ALWAYS_REASON : OPEN_REASON,
        correction,
      },
    };
  };
  return kind ? playerHold(port.secret, subject, kind, detailHold) : detailHold();
}

async function playerHold(
  secret: string,
  subject: TicketSubject,
  kind: AbuseKind,
  residentHold?: () => Promise<PersonalDetailsAnswer>,
): Promise<PersonalDetailsAnswer> {
  const correction = await signTicket(secret, {
    ...subject,
    action: "correct",
    kinds: [],
    rest: [],
    dispute: { kind, id: crypto.randomUUID() },
  });
  return {
    ...abuseAnswer(kind, correction, !residentHold, false),
    ...(residentHold && { residentHold }),
  };
}

function abuseAnswer(
  kind: AbuseKind,
  correction: string,
  allowResident: boolean,
  disputed: boolean,
): Extract<PersonalDetailsAnswer, { disputed: boolean }> {
  return {
    status: 422,
    allowResident,
    disputed,
    body: {
      error: "abuse",
      outcome: "refused",
      kinds: [kind],
      correction,
      reason: `We held this for ${ABUSE_REASONS[kind]}, so you can reword it and try again.`,
    },
  };
}

interface TicketSubject {
  readonly audience?: "open" | "private" | "solo";
  readonly tenantId: string;
  readonly worldId: string;
  readonly principalId: string;
  readonly text: string;
}
interface Ticket extends TicketSubject {
  readonly playerBlock?: AbuseKind;
  readonly dispute?: { kind: AbuseKind; id: string };
  readonly action: "confirm" | "correct";
  readonly kinds: readonly PersonalDetailKind[];
  /** A correction's other kinds the earlier judgement found, still to be ruled on. */
  readonly rest: readonly PersonalDetailKind[];
}

const TICKET_TYPE = "clockgrove-personal-details+jwt";
const utf8 = new TextEncoder();

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function ticketKey(secret: string): Uint8Array {
  if (secret.length === 0) throw new Error("personal-details ticket secret required");
  return utf8.encode(secret);
}

/** An HS256 JWT, as the guest retry and connection tickets are; its subject is the principal. */
function signTicket(secret: string, ticket: Ticket): Promise<string> {
  return new SignJWT({
    action: ticket.action,
    dispute: ticket.dispute,
    playerBlock: ticket.playerBlock,
    audience: ticket.audience,
    tenantId: ticket.tenantId,
    worldId: ticket.worldId,
    text: ticket.text,
    kinds: ticket.kinds,
    rest: ticket.rest,
  })
    .setProtectedHeader({ alg: "HS256", typ: TICKET_TYPE })
    .setSubject(ticket.principalId)
    .setExpirationTime(Math.floor(now() / 1000) + PERSONAL_DETAILS_TICKET_SECONDS)
    .sign(ticketKey(secret));
}

/** The ticket when it is signed, unexpired and names this principal, world and exact text. */
async function readTicket(
  secret: string,
  header: string | null,
  subject: TicketSubject,
): Promise<Ticket | undefined> {
  if (header === null || secret.length === 0) return undefined;
  try {
    const { payload: claims } = await jwtVerify(header, ticketKey(secret), {
      algorithms: ["HS256"],
      typ: TICKET_TYPE,
      subject: subject.principalId,
      requiredClaims: ["exp"],
      currentDate: nowDate(),
    });
    if (
      (claims.action !== "confirm" && claims.action !== "correct") ||
      claims.tenantId !== subject.tenantId ||
      claims.worldId !== subject.worldId ||
      claims.text !== subject.text ||
      claims.audience !== subject.audience ||
      !Array.isArray(claims.kinds)
    )
      return undefined;
    const known = (values: unknown) =>
      (Array.isArray(values) ? values : []).filter((kind): kind is PersonalDetailKind =>
        (PERSONAL_DETAIL_KINDS as readonly unknown[]).includes(kind),
      );
    const kinds = known(claims.kinds);
    if (claims.action === "correct" && claims.dispute) {
      const dispute = claims.dispute as NonNullable<Ticket["dispute"]>;
      if (!Object.hasOwn(ABUSE_REASONS, dispute.kind) || typeof dispute.id !== "string")
        return undefined;
      return { ...subject, action: "correct", kinds, rest: [], dispute };
    }
    // A confirmation only ever names kinds an invited player may confirm.
    if (
      claims.action === "confirm" &&
      !kinds.every((kind) => CONFIRMABLE_PERSONAL_DETAILS.includes(kind))
    )
      return undefined;
    const playerBlock = claims.playerBlock as AbuseKind | undefined;
    if (playerBlock !== undefined && !Object.hasOwn(ABUSE_REASONS, playerBlock)) return undefined;
    return {
      ...subject,
      action: claims.action,
      kinds,
      rest: known(claims.rest),
      ...(playerBlock && { playerBlock }),
    };
  } catch {
    return undefined;
  }
}
