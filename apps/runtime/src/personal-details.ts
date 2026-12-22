import {
  ALWAYS_REFUSED_PERSONAL_DETAILS,
  CONFIRMABLE_PERSONAL_DETAILS,
  judgePersonalDetails,
  PERSONAL_DETAIL_KINDS,
  type PersonalDetailKind,
  type PersonalDetailsJudgement,
  type PersonalDetailsPolicy,
  personalDetailsVerdict,
  type ShadowDecider,
} from "@clockgrove/application";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  type ModelGateway,
} from "@clockgrove/model-gateway";
import { base64url } from "jose";
import { now } from "./clock.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import type { RuntimeScope } from "./types.js";

/** The longest heard text waits for the judge; a later answer leaves it unjudged. */
export const PERSONAL_DETAILS_DEADLINE_MS = 3000;
/** The request header a resend carries its confirmation or correction ticket in. */
export const PERSONAL_DETAILS_HEADER = "X-Clockgrove-Personal-Details";
export const PERSONAL_DETAILS_TICKET_SECONDS = 600;

/** The world's own names and places, and whether the space is open to strangers. */
export interface PersonalDetailsSpace {
  readonly names: readonly string[];
  readonly places: readonly string[];
  readonly open: boolean;
}

/** The personal-details door (issue 1889); absent, nothing is judged. */
export interface PersonalDetailsPort {
  /** Read as the caller. */
  world(scope: RuntimeScope, context: TrustedContext): Promise<PersonalDetailsSpace>;
  /**
   * Whether text in this timeline is judged: false with models off for this check, that is
   * without the world gateway's key or a configured judge, or on a branch timeline, whose live
   * provider bindings are withheld.
   */
  judges(scope: RuntimeScope): boolean;
  /** The judge for this caller; undefined when models are on but no judge is configured. */
  decider(scope: RuntimeScope, context: TrustedContext): ShadowDecider | undefined;
  readonly policy: PersonalDetailsPolicy | undefined;
  /** The world lets the confirmable kinds through (`PERSONAL_DETAILS=opt-out`). */
  readonly optOut: boolean;
  /** Signs confirmation and correction tickets. */
  readonly secret: string;
  /** Keeps background work alive after the response (the Worker's `waitUntil`). */
  readonly retain?: (work: Promise<unknown>) => void;
}

const CONFIRM_REASON =
  "That looks like a real phone number, home address, email or full name. Send it again to confirm you mean to share it with the players here.";
const ALWAYS_REASON =
  "That looks like a real password or ID number, so nothing was sent or kept. Leave it out and try again.";
const OPEN_REASON =
  "That looks like a real phone number, home address, email or full name, and strangers can see this space, so nothing was sent or kept. Leave it out and try again.";
const UNAVAILABLE_REASON =
  "The check for personal details did not answer, so nothing was sent or kept. Try again in a moment.";

export type PersonalDetailsAnswer =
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
    };

interface Door {
  readonly port: PersonalDetailsPort | undefined;
  readonly texts: readonly string[];
  readonly scope: RuntimeScope;
  readonly context: TrustedContext;
  readonly ticket: string | null;
}

/** Whether this request's text is judged at all: a bound door, models on, some text. */
export function personalDetailsJudged(
  port: PersonalDetailsPort | undefined,
  scope: RuntimeScope,
  texts: readonly string[],
): port is PersonalDetailsPort {
  return port !== undefined && texts.some((text) => text.trim() !== "") && port.judges(scope);
}

/** The judge and its policy, or undefined when models are on but no judge can be reached. */
function bound(port: PersonalDetailsPort, door: Pick<Door, "scope" | "context">) {
  if (port.policy === undefined) return undefined;
  const decider = port.decider(door.scope, door.context);
  return decider === undefined ? undefined : { port, policy: port.policy, decider };
}

async function judged(
  door: Pick<Door, "scope" | "context">,
  judge: NonNullable<ReturnType<typeof bound>>,
  message: string,
): Promise<(PersonalDetailsJudgement & { readonly open: boolean }) | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const judgement = async () => {
    const world = await judge.port.world(door.scope, door.context);
    const answer = await judgePersonalDetails({
      text: message,
      world: { names: world.names, places: world.places },
      policy: judge.policy,
      decider: judge.decider,
      callId: `personal-details:${crypto.randomUUID()}`,
    });
    return { ...answer, open: world.open };
  };
  try {
    return await Promise.race([
      // A world that cannot be read leaves the text unjudged, as a failed call does.
      judgement().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PERSONAL_DETAILS_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const UNAVAILABLE: PersonalDetailsAnswer = {
  status: 503,
  body: { error: "personal-details-unavailable", reason: UNAVAILABLE_REASON },
};

/**
 * The door for text others will hear: undefined lets it go ahead, otherwise the refusal, the
 * confirmation request or the unavailable answer. No answer echoes the text or the detail. With
 * models on, a judge that is not configured, fails or is late holds the text.
 */
export async function personalDetailsDoor(door: Door): Promise<PersonalDetailsAnswer | undefined> {
  const { port } = door;
  if (!personalDetailsJudged(port, door.scope, door.texts)) return undefined;
  const message = door.texts.join("\n");
  const subject = {
    tenantId: door.scope.tenantId,
    worldId: door.scope.worldId,
    principalId: door.context.principalId,
    text: await sha256(message),
  };
  const ticket = await readTicket(port.secret, door.ticket, subject);
  if (ticket?.action === "confirm") return undefined;
  // A correction reverses the kinds it names; any other hit in the same text still counts.
  const corrected = ticket?.action === "correct" ? ticket.kinds : [];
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
  if (judge === undefined) return UNAVAILABLE;
  const judgement = await judged(door, judge, message);
  const verdict = personalDetailsVerdict({
    status: judgement?.status ?? "unjudged",
    kinds: (judgement?.kinds ?? []).filter((kind) => !corrected.includes(kind)),
    space: judgement?.open === true ? "open" : "invited",
    optOut: port.optOut,
    confirmed: false,
  });
  if (verdict.outcome === "allow") return undefined;
  if (verdict.outcome === "unjudged") return UNAVAILABLE;
  const { kinds } = verdict;
  const correction = await signTicket(port.secret, {
    ...subject,
    action: "correct",
    kinds: [...corrected, ...kinds],
  });
  if (verdict.outcome === "confirm")
    return {
      status: 422,
      body: {
        error: "personal-details",
        outcome: "confirm",
        kinds,
        reason: CONFIRM_REASON,
        confirmation: await signTicket(port.secret, { ...subject, action: "confirm", kinds }),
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
}

/**
 * Text only its sender sees is judged in the background and never held: a hit logs one
 * contentless line. The work is kept alive past the response; every fault is swallowed.
 */
export function personalDetailsSeen(door: Omit<Door, "ticket">): void {
  const { port } = door;
  if (!personalDetailsJudged(port, door.scope, door.texts)) return;
  const judge = bound(port, door);
  if (judge === undefined) return;
  const work = (async () => {
    const judgement = await judged(door, judge, door.texts.join("\n"));
    if (judgement === undefined || judgement.kinds.length === 0) return;
    console.info(
      JSON.stringify({
        event: "personal-details-seen",
        tenantId: door.scope.tenantId,
        worldId: door.scope.worldId,
        principalId: door.context.principalId,
        kinds: judgement.kinds,
      }),
    );
  })().catch(() => undefined);
  port.retain?.(work);
}

interface TicketSubject {
  readonly tenantId: string;
  readonly worldId: string;
  readonly principalId: string;
  readonly text: string;
}
interface Ticket extends TicketSubject {
  readonly action: "confirm" | "correct";
  readonly kinds: readonly PersonalDetailKind[];
}

const TICKET_CONTEXT = "clockgrove.personal-details.v1:";
const utf8 = new TextEncoder();

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function ticketKey(secret: string): Promise<CryptoKey> {
  if (secret.length === 0) throw new Error("personal-details ticket secret required");
  return crypto.subtle.importKey(
    "raw",
    utf8.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signTicket(secret: string, ticket: Ticket): Promise<string> {
  const payload = base64url.encode(
    JSON.stringify({
      v: 1,
      action: ticket.action,
      tenantId: ticket.tenantId,
      worldId: ticket.worldId,
      principalId: ticket.principalId,
      text: ticket.text,
      kinds: ticket.kinds,
      exp: Math.floor(now() / 1000) + PERSONAL_DETAILS_TICKET_SECONDS,
    }),
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await ticketKey(secret),
    utf8.encode(TICKET_CONTEXT + payload),
  );
  return `${payload}.${base64url.encode(new Uint8Array(signature))}`;
}

/** The ticket when it is signed, unexpired and names this principal, world and exact text. */
async function readTicket(
  secret: string,
  header: string | null,
  subject: TicketSubject,
): Promise<Ticket | undefined> {
  if (header === null || secret.length === 0) return undefined;
  const [payload, signature, extra] = header.split(".");
  if (payload === undefined || signature === undefined || extra !== undefined) return undefined;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await ticketKey(secret),
      new Uint8Array(base64url.decode(signature)),
      utf8.encode(TICKET_CONTEXT + payload),
    );
    if (!valid) return undefined;
    const claims = JSON.parse(new TextDecoder().decode(base64url.decode(payload))) as Record<
      string,
      unknown
    >;
    if (
      claims.v !== 1 ||
      (claims.action !== "confirm" && claims.action !== "correct") ||
      typeof claims.exp !== "number" ||
      claims.exp <= now() / 1000 ||
      claims.tenantId !== subject.tenantId ||
      claims.worldId !== subject.worldId ||
      claims.principalId !== subject.principalId ||
      claims.text !== subject.text ||
      !Array.isArray(claims.kinds)
    )
      return undefined;
    const kinds = claims.kinds.filter((kind): kind is PersonalDetailKind =>
      (PERSONAL_DETAIL_KINDS as readonly unknown[]).includes(kind),
    );
    // A confirmation only ever names kinds an invited player may confirm.
    if (
      claims.action === "confirm" &&
      !kinds.every((kind) => CONFIRMABLE_PERSONAL_DETAILS.includes(kind))
    )
      return undefined;
    return { ...subject, action: claims.action, kinds };
  } catch {
    return undefined;
  }
}

/**
 * The personal-details judge for one caller's text, or undefined without the world gateway's key.
 * It reuses the moderation judge's policy and is not usage-admitted: it guards the world's history.
 */
export function personalDetailsDecider(
  environment: ModelGatewayEnvironment & { readonly RUNTIME_SIGNING_SECRET?: string },
  policy: PersonalDetailsPolicy,
  scope: RuntimeScope,
  attribution: { readonly principalId: string; readonly personaId?: string },
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
): ShadowDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway("personal-details", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => policy.maxCostMicrousd),
    accounting: featureAccounting(connect, scope, "personal-details"),
    safetyIdentifier: modelSafetyIdentifier(environment.RUNTIME_SIGNING_SECRET),
    now,
  });
  // The call is for the space the text is sent in, not an actor; the shadow adapter only takes an
  // actor's attribution, so the space's replaces it on the way to the gateway.
  const spaceGateway: Pick<ModelGateway, "decide"> = {
    decide: (request) =>
      gateway.decide({
        ...request,
        attribution: {
          ...request.attribution,
          actorId: null,
          audience: { kind: "space", id: scope.spaceId },
        },
      }),
  };
  return gatewayShadowDecider(spaceGateway, {
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    actorId: "",
    principalId: attribution.principalId,
    ...(attribution.personaId === undefined ? {} : { personaId: attribution.personaId }),
  });
}
