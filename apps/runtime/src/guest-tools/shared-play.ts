import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import {
  LIVING_APPEND_META,
  LIVING_REPORT_META,
  type LivingInputs,
  livingAnswers,
} from "@clockgrove/contracts/client";
import { sha256Hex } from "@clockgrove/kernel";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import { SignJWT } from "jose";
import {
  type AttemptDetails,
  attemptSpeech,
  freshAttempts,
  isWordsCommand,
  visitorContexts,
} from "../attempt-envelope.js";
import { nowDate } from "../clock.js";
import { GUEST_RETRY_MS } from "../guest-actions.js";
import {
  citeItems,
  guestCitation,
  type LookNews,
  type PrivateRead,
  placeReads,
  privateReads,
  type WritingSources,
  writingSources,
} from "../guest-citations.js";
import { GUEST_JOIN_ROUTE, GUEST_PATH, PERCEPTIONS } from "../guest-shared.js";
import { REPORT_ROUTE } from "../living-reports.js";
import { PERSONAL_DETAILS_HEADER } from "../personal-details.js";
import { admissionChecks, guestLookup, playChecks, playRoute } from "../play-caller.js";
import { playAnswer, playFailed, playWorld } from "../play-metrics.js";
import {
  deletionReads,
  deletionReceipt,
  type HistoryRequest,
  historyRequests,
} from "../player-history.js";
import { findSensitiveText, stringLeaves } from "../sensitive-text.js";
import { WORLD_MCP_READ_MAX_ARGUMENT_BYTES } from "../world-mcp-reads.js";
import { accepted, ClaimCheckFailed, parsed, requestRefused, SharedRefusal } from "./accepted.js";
import { continueCatchUp } from "./catch-up.js";
import { broughtWords, erasable, withheldWords, withoutPlayed } from "./erased-words.js";
import type { GuestCommand, GuestLook } from "./family.js";
import {
  guestCommands,
  guestFamilies,
  guestOpening,
  inOrder,
  namedParts,
} from "./listed-families.js";
import { lookActs } from "./look-acts.js";
import { MADE } from "./made.js";
import type { ShownFile } from "./opened-file.js";
import {
  actCaption,
  actSummary,
  committedOutcome,
  enrichOutcome,
  isActSentence,
  lookedAct,
  performedOf,
  plain,
  receiptId,
  receiptValue,
  waitingOutcome,
  withReceipt,
} from "./outcomes.js";
import { withPassage } from "./passage.js";
import { lookForPlay } from "./play.js";
import { definePlayedAct, keepRun, type Run, sequenceSteps } from "./played-acts.js";
import { resolveNames } from "./recipient.js";
import {
  atPlace,
  defineGuestTool,
  type GuestToolContext,
  joinsCurrentWorld,
  type PlayAnswer,
  type PlayVisit,
  placeTools,
} from "./registry.js";
import {
  appOnly,
  FILE_WORDS,
  type Fields,
  KEY_REUSED,
  KEYED,
  key,
  kind,
  list,
  message,
  object,
  orderedJson,
  presents,
  ticket,
  turnMedia,
} from "./schema.js";
import { type GuestTurn, guestTurns, visitorTurn } from "./turn-content.js";
import { playWords } from "./word-sequence.js";

const lookFields = inOrder(namedParts((family) => family.look?.fields));

/** What a shared look answers. */
type SharedLook = GuestLook & { readonly actions: readonly Fields[] };

/** A personal-details answer: the command was held before anything was kept. */
function personalDetailsHold(error: unknown) {
  return (
    error === "abuse" || error === "personal-details" || error === "personal-details-unavailable"
  );
}

/**
 * Text the runtime may refuse as sensitive, or that the personal-details judge has not yet cleared
 * (every string the command's payload carries: speech, an emote, a whisper, an exit, a name or
 * description, an id the caller chose), is never kept before its answer: only a referee request can restore
 * the payload from the matching retry. Other withheld requests keep an empty marker.
 */
function withheldBytes(bytes: string) {
  if (holdsSensitiveText(bytes)) return true;
  try {
    const payload = message(
      message(decodeCanonicalNode(message(JSON.parse(bytes))?.command))?.payload,
    );
    return stringValues(payload).some((value) => value.trim() !== "");
  } catch {
    return true;
  }
}

/** Every string value in a payload, at any depth; its field names are the tools' own. */
function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(stringValues);
}

function holdsSensitiveText(bytes: string) {
  let leaves: string[] = [];
  try {
    leaves = stringLeaves(JSON.parse(bytes));
  } catch {}
  return [bytes, ...leaves].some((text) => findSensitiveText(text).length > 0);
}

export { SharedRefusal };

/** The body of a refusal, or undefined for any other failure. */
const refusalOf = (error: unknown) => (error instanceof SharedRefusal ? error.body : undefined);

/** The shared space's browser scope, as every runtime visitor route takes it. */
export function sharedScope(value: unknown): Fields {
  const { tenantId, worldId, timelineId, spaceId } = message(value) ?? {};
  return { tenantId, worldId, timelineId, spaceId };
}

/** A shared refusal for a world that does not let guests in: no issuer, or no opt-in. */
export const NOT_SHARED = {
  ok: false,
  status: 403,
  error: "guests-not-shared",
  reason: "This world does not let guests join its shared space.",
};

/** A command result's canonical body, or undefined for any other answer. */
function canonical(body: unknown): Fields | undefined {
  try {
    return message(decodeCanonicalNode(body));
  } catch {
    return undefined;
  }
}

/** The refused outcome a command result carries, or undefined when it carries none. */
function commandRefusal(body: unknown): Fields | undefined {
  const value = message(canonical(body)?.value);
  const refusal = message(value?.refusal);
  if (value?.status === "refused" && refusal)
    return {
      status: "refused",
      code: refusal.code,
      ...(value.others !== undefined && { others: value.others, clockChanges: value.clockChanges }),
      reason:
        refusal.code === "unavailable" &&
        typeof refusal.reason === "string" &&
        refusal.reason.startsWith("Which one? ")
          ? refusal.reason
          : plain(refusal.code, refusal.reason),
      // What the player agrees to by naming the warned command.
      ...(refusal.code === "confirmation-required" && { confirm: canonical(body)?.commandId }),
      // Who has yet to agree to an undo, and what they agree to.
      ...(refusal.undoId !== undefined && { undoId: refusal.undoId, waiting: refusal.waiting }),
    };
  if (value?.status !== "denied") return undefined;
  return {
    status: "refused",
    code: value.reasonCode,
    reason: plain(value.reasonCode, value.reason),
  };
}

/**
 * Attempts of one command's exact bytes while the runtime answers 5xx (its retry rule), and of an act
 * the world outran.
 */
const COMMAND_ATTEMPTS = 3;
/** How long an act waits for a world that is catching up before it answers `pending`. Decision: well inside a client's usual minute. */
const CATCH_UP_WAIT_MS = 20_000;

export const RETRY_TYPE = "clockgrove-guest-retry+jwt";
// Five minutes for the client to recover a timed-out answer, without an indefinite replay window.
const RETRY_SECONDS = GUEST_RETRY_MS / 1000;
export const encoder = new TextEncoder();
export const retrySubject = (token: string, member?: string) =>
  sha256Hex(encoder.encode(member ? JSON.stringify([member, token]) : token));

const GUEST_ACTIONS = "/internal/guest-actions";

/** A keyed action's claim, held by the one call that runs it. */
export interface Claim {
  readonly operation: string;
  /**
   * Stores the command bytes before they are submitted; answers the bytes to submit. `cleared`
   * keeps them after their text was committed, in place of the marker kept before. `replaces` are
   * bytes kept before that the world refused, writing nothing: these take their place.
   */
  keep(
    bytes: string,
    listener?: string,
    as?: {
      readonly type?: string;
      readonly cleared?: boolean;
      readonly replaces?: string | undefined;
    },
  ): Promise<{ readonly bytes: string; readonly listener?: string | undefined }>;
  /** Called just before observing: throws `Superseded` unless this call still holds the claim. */
  held(): Promise<void>;
}

/** A keyed action's claim taken over by another call while this one was away. */
class Superseded extends Error {
  constructor(readonly state: Fields) {
    super("keyed action superseded");
  }
}

/** A lost holder's command held a sensitive-looking detail, so its bytes were not kept to resend. */
const WITHHELD = {
  status: "pending",
  code: "action-unknown",
  reason:
    "An earlier call with this key may have done this, and its text is not kept for a retry. Look before trying again; repeating the action could do it twice.",
};

/** A keyed action another call is still running: the same key and action again is safe. */
const RUNNING = {
  status: "pending",
  code: "action-running",
  reason:
    "Another call with this key is still running this action. Send the same key and action again for its answer.",
};

/** The parts of a world's guest MCP that shared play uses. */
export interface SharedGuest {
  readonly visit?: (call: PlayVisit) => ReturnType<PlayAnswer>;
  readonly operation?: (path: string, input: Request) => Promise<Response>;
  readonly member?: {
    credential: string;
    subject: string;
    destination(token: string): Promise<Fields>;
  };
  readonly games?: ((request: Request) => Promise<Response>) | undefined;
  readonly runtime?: ((request: Request) => Promise<Response>) | undefined;
  readonly charge?:
    | ((
        token: string,
        bodyBytes: number,
      ) => Promise<
        { readonly status: number; readonly error: string; readonly reason?: string } | undefined
      >)
    | undefined;
  readonly retrySecret?: string | undefined;
}

/**
 * Shared play: the guest token is the guest identity of a world that lets guests into
 * its shared space, and every move is the runtime's own visitor command for that identity. Each
 * call is charged to the guest's own MCP budgets (`charge`, `bodyBytes` of this exchange).
 */
export function sharedPlay(guest: SharedGuest, origin: string, bodyBytes: number) {
  async function send(
    serve: "games" | "runtime",
    path: string,
    token?: string,
    body?: unknown,
    ticket?: string,
    turn?: GuestTurn,
    history?: HistoryRequest | typeof deletionReceipt,
    internal?: PrivateRead,
    beforePick?: (type: string, payload: Fields) => Promise<void>,
    speech?: AttemptDetails,
  ): Promise<Response> {
    const read =
      path === PERCEPTIONS || path === "sceneView" || path === "commandContext" ? path : undefined;
    const entry = admissionChecks();
    if (path === GUEST_JOIN_ROUTE && entry?.entering && entry.town && !entry.door)
      entry.guestBytes = bodyBytes;
    const file = body instanceof ReadableStream;
    const headers = new Headers({
      "content-type": file ? "application/octet-stream" : "application/json",
    });
    if (guest.member && serve === "runtime")
      headers.set("authorization", `Bearer ${guest.member.credential}`);
    else if (token !== undefined && !guest.member) headers.set("authorization", `Bearer ${token}`);

    if (ticket !== undefined) headers.set(PERSONAL_DETAILS_HEADER, ticket);
    const operation = serve === "runtime" && guest.operation;
    const handler =
      serve === "games"
        ? guest.games
        : operation
          ? (input: Request) => operation(path, input)
          : guest.runtime;
    if (handler === undefined) throw new SharedRefusal(NOT_SHARED);
    const request = new Request(
      operation || read ? new URL(operation ? "/mcp" : "/", origin) : `${origin}${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers,
        ...(body !== undefined && {
          body: file || typeof body === "string" ? body : JSON.stringify(body),
        }),
        ...(file && { duplex: "half" }),
      } as RequestInit,
    );
    if (internal) privateReads.set(request, internal);
    if (read && !operation) placeReads.set(request, read);
    if (history === deletionReceipt) deletionReads.add(request);
    else if (history) historyRequests.set(request, history);
    if (turn) guestTurns.set(request, turn);
    if (speech) attemptSpeech.set(request, speech);
    if (beforePick) freshAttempts.set(request, beforePick);
    const dispatch = () => handler(request);
    const response = await (serve === "runtime"
      ? playRoute(dispatch)
      : path === GUEST_PATH && body === undefined && token !== undefined && !guest.member
        ? guestLookup(token, dispatch)
        : dispatch());
    if (
      response.status === 401 &&
      message(await parsed(response.clone()))?.reason === "membership-banned"
    )
      throw new SharedRefusal({
        ok: false,
        status: 403,
        error: "player-removed",
        reason: "You were removed from this world.",
      });
    return response;
  }
  async function call(...args: Parameters<typeof send>) {
    const response = await send(...args);
    return { status: response.status, ok: response.ok, body: await parsed(response) };
  }
  const required = async (...args: Parameters<typeof send>) => accepted(await send(...args));
  /** One read of the world, asked again while it lives through the time since anyone was last there. */

  async function observe(
    path: string,
    token: string,
    scope: Fields,
    extra: Fields = {},
    history?: HistoryRequest | typeof deletionReceipt,
    held?: Claim["held"],
    internal?: PrivateRead,
  ) {
    const deadline = nowDate().getTime() + CATCH_UP_WAIT_MS;
    for (;;) {
      // A look, report or catch-up delay can outlive the claim.
      if (held) await held();
      try {
        const response = await required(
          "runtime",
          path,
          token,
          { version: 1, ...scope, ...extra },
          undefined,
          undefined,
          history,
          internal,
        );
        if (path === "commandContext" && !history)
          visitorContexts.set(observe, { token, context: response });
        return response;
      } catch (error) {
        if (
          !(error instanceof SharedRefusal) ||
          error.body.error !== "world_catching_up" ||
          !(await continueCatchUp(deadline))
        )
          throw error;
      }
    }
  }

  const delivered = new WeakMap<
    SharedLook,
    {
      token: string;
      scope: Fields;
      entering: boolean;
      value: LookNews;
    }
  >();

  async function perceptions(
    token: string,
    scope: Fields,
    look?: SharedLook,
    entry?: { entering: true },
    held?: Claim["held"],
  ) {
    const news = look && delivered.get(look);
    if (look) delivered.delete(look);
    const read =
      news &&
      news.token === token &&
      news.entering === !!entry &&
      Object.entries(sharedScope(scope)).every(([key, value]) => news.scope[key] === value)
        ? news.value
        : await observe(PERCEPTIONS, token, scope, entry, undefined, held);
    let items = list(read.items);
    if (look)
      for (const family of guestFamilies) items = family.look?.perceptions?.(look, items) ?? items;
    return {
      ...(entry && typeof read.opening === "string" && { opening: read.opening }),
      perceived: Array.isArray(read.perceived) ? read.perceived.map(String) : [],
      speech: list(read.speech),
      items,
    };
  }

  async function lookAt(
    token: string,
    scope: Fields,
    selection?: string | { targets: true } | { joining: true },
    includeEffect: (id: unknown) => boolean = () => true,
    receipt?: typeof deletionReceipt,
    onWorld?: PrivateRead["onWorld"],
    entering?: boolean,
    held?: Claim["held"],
  ): Promise<SharedLook> {
    const placeId = typeof selection === "string" ? selection : undefined;
    const internal: PrivateRead = {
      ...(typeof selection === "object" && selection),
      ...(onWorld && { onWorld }),
    };
    // The owner checks a named room before it moves the cursor.
    if (entering !== undefined)
      internal.news = { entering, ...(placeId !== undefined && { placeId }) };
    const looked = await observe(
      "sceneView",
      token,
      scope,
      {},
      receipt,
      internal.news && held,
      internal,
    );
    const seen = Array.isArray(looked.acts)
      ? {
          ...looked,
          acts: list(looked.acts).map((act) => lookedAct(act, includeEffect(act.commandId))),
        }
      : looked;
    if (placeId !== undefined && placeId !== seen.spaceId)
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "unknown-id",
        reason: "That is not your current place.",
      });
    const shown = lookFields.flatMap(([name, { value }]) => {
      const given = value(seen);
      return given === undefined ? [] : [[name, given] as const];
    });
    const look = {
      ...(Object.fromEntries(shown) as unknown as GuestLook),
      actions: lookActs(seen),
    };
    for (const family of guestFamilies) family.look?.remember?.(look, seen);
    if (internal.writers) writingSources.set(look, internal.writers);
    if (internal.news?.value)
      delivered.set(look, {
        token,
        scope: sharedScope(scope),
        entering: internal.news.entering,
        value: internal.news.value,
      });
    return look;
  }

  /**
   * Submits one command's exact bytes, again on a 5xx as the runtime asks (same command id, same
   * envelope), and answers it as an outcome. Still unanswered, the outcome is `pending` with a
   * `retry` that `play_act` resubmits unchanged, so a repeat can never apply it twice.
   */
  async function submit(
    token: string,
    bytes: string,
    listener?: string,
    ticket?: string,
    mayHaveCommitted = false,
    beforePick?: (type: string, payload: Fields) => Promise<void>,
  ) {
    if (!guest.retrySecret)
      throw new SharedRefusal({ ok: false, status: 503, error: "retry-unavailable" });
    let status = 0;
    let body: unknown;
    let referral: unknown;
    const outcome = await send();
    return referral ? enrichOutcome(outcome, { referral }) : outcome;

    async function send(): Promise<Fields> {
      const speech: AttemptDetails = {};
      // An attempt answered by neither a receipt nor a personal-details hold may still commit
      // (`owner_mailbox_timeout`), so a later hold is no answer for this command. A retry token
      // carries this from the call that issued it.
      let uncertain = mayHaveCommitted;
      const deadline = nowDate().getTime() + CATCH_UP_WAIT_MS;
      for (let attempt = 0; attempt < COMMAND_ATTEMPTS; attempt++) {
        if (status >= 500 && !personalDetailsHold(message(body)?.error)) uncertain = true;
        try {
          ({ status, body } = await call(
            "runtime",
            "/v1/runtime/commands",
            token,
            bytes,
            ticket,
            undefined,
            undefined,
            undefined,
            attempt === 0 ? beforePick : undefined,
            speech,
          ));
          referral ??= message(body)?.referral;
        } catch (error) {
          if (error instanceof SharedRefusal) throw error;
          status = 503;
          body = { error: "runtime_unreachable" };
        }
        // Too much is happening in the place for new acts: nothing ran, and it says when to ask again.
        if (status < 500 || message(body)?.error === "place_overloaded") break;
        // The world is living through the time since anyone was last there, or the time this act took.
        if (message(body)?.error === "world_catching_up") {
          if (!(await continueCatchUp(deadline))) break;
          attempt = -1;
        }
      }
      // A retry token is readable, so text holding a sensitive-looking detail is never put in one.
      const unkept = {
        status: "pending",
        reason:
          "The world has not answered whether this happened, and this text is not kept for a retry. Look before trying again; repeating the action could do it twice.",
      };
      const continuation = (outcome: Fields) =>
        speech.nextAct ? enrichOutcome(outcome, { nextAct: speech.nextAct }) : outcome;
      const retry = async (code: unknown) =>
        continuation({
          status: "pending",
          code,
          reason:
            "The world has not answered whether this happened. Pass this retry back to ask again; repeating the action could do it twice.",
          // Every retry follows an attempt that may have committed; the token says so.
          retry: await new SignJWT({ bytes, listener, uncertain: true })
            .setProtectedHeader({ alg: "HS256", typ: RETRY_TYPE })
            .setSubject(retrySubject(token, guest.member?.subject))
            .setExpirationTime(Math.floor(nowDate().getTime() / 1000) + RETRY_SECONDS)
            .sign(encoder.encode(guest.retrySecret!)),
        });
      if (uncertain && personalDetailsHold(message(body)?.error)) {
        // The check could not run: the original command, unchanged, may be asked about again. Its
        // token goes back only to its own sender.
        if (message(body)?.error === "personal-details-unavailable" && !holdsSensitiveText(bytes))
          return retry("personal-details-unavailable");
        return { ...unkept, code: "action-unknown" };
      }
      const result = canonical(body);
      const value = message(result?.value);
      if (value?.status === "preview")
        return continuation({ status: "preview", stakes: value.stakes });
      referral ??= result?.referral;
      if (value?.status === "committed")
        return continuation(
          committedOutcome(
            speech.text === undefined ? value : { ...value, spoken: speech.text },
            list(result?.events),
            result?.commandId,
          ),
        );
      if (value?.status === "waiting")
        return continuation(waitingOutcome(result?.commandId, value));
      const declined = commandRefusal(body);
      if (declined)
        return continuation(
          withReceipt(
            declined.confirm && value?.ruling ? { ...declined, ruling: value.ruling } : declined,
            value ?? {},
            result?.commandId,
          ),
        );
      if (message(body)?.error === "place_overloaded" && !uncertain) {
        const seconds = message(body)?.retryAfterSeconds;
        return {
          status: "refused",
          code: "place_overloaded",
          retryAfterSeconds: seconds,
          reason: `So much is happening here that nothing new can be done just now. Nothing happened; try again in ${seconds} seconds.`,
        };
      }
      if (status >= 500 && !personalDetailsHold(message(body)?.error) && holdsSensitiveText(bytes))
        return { ...unkept, code: message(body)?.error ?? `http-${status}` };
      if (status >= 500 && !personalDetailsHold(message(body)?.error))
        return retry(message(body)?.error ?? `http-${status}`);
      return continuation(refused(status, body));
    }
  }

  /** An answer that did nothing, as a refused outcome: the world's code and its plain reason. */
  function refused(status: number, body: unknown): Fields {
    const error = message(body);
    // Held for personal details: nothing was kept. The same text sent again with the confirmation
    // or correction ticket as `ticket` goes ahead (docs/protocols/personal-details.md).
    if (error?.error === "personal-details" || error?.error === "abuse")
      return {
        status: "refused",
        code: error.error,
        outcome: error.outcome,
        kinds: error.kinds,
        reason: error.reason,
        ...(typeof error.confirmation === "string" && { confirmation: error.confirmation }),
        correction: error.correction,
      };
    if (error?.error === "personal-details-unavailable")
      return { status: "refused", code: "personal-details-unavailable", reason: error.reason };
    return {
      status: "refused",
      code: error?.error ?? `http-${status}`,
      ...(typeof error?.category === "string" && { category: error.category }),
      ...(error?.reason !== undefined && { reason: plain(error.error, error.reason) }),
    };
  }

  /**
   * A `visitor.*` command built as the client's `visitorRequest` builds it, answered as an outcome.
   * An act first lives the world up to now, so what falls due since the state it names was read
   * refuses it. That wrote nothing: it is sent anew from the state there now.
   */
  async function command(
    token: string,
    scope: Fields,
    kind: string,
    payload: Fields,
    listener?: string,
    ticket?: string,
    claim?: Claim,
    outran: {
      readonly attempt: number;
      readonly replaces?: string;
      readonly leaveId?: string | undefined;
    } = {
      attempt: 1,
    },
  ): Promise<Fields> {
    const type = `visitor.${kind}`;
    const revised = guestCommands.get(type)?.partitionRevision === true;
    // An act that starts from no one state is sent while the world still catches up: its own answer
    // says so, with a retry.
    const visiting = visitorContexts.get(observe);
    const initial =
      isWordsCommand(type) &&
      guest.operation &&
      visiting?.token === token &&
      visiting.context.partitionRevision !== undefined &&
      !payload.toolId &&
      !payload.targetId
        ? visiting.context
        : undefined;
    const context =
      initial ??
      (await observe("commandContext", token, scope, revised ? {} : { revision: false }));
    const checks = playChecks();
    const commandId = outran.leaveId ?? checks?.commandId ?? crypto.randomUUID();
    if (checks) delete checks.commandId;
    const { tenantId, worldId, timelineId } = scope;
    const personaId = context.personaId;
    const bytes = JSON.stringify({
      schemaVersion: 1,
      ...scope,
      requireVisitorIdentity: true,
      routingEpoch: context.routingEpoch,
      authorityEpoch: context.authorityEpoch,
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId,
        type,
        target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
        expected: revised ? { partitionRevision: BigInt(String(context.partitionRevision)) } : {},
        issuedAt: nowDate().toISOString(),
        context: { version: 1, correlationId: `correlation-${commandId}`, requestId: commandId },
        attribution: {
          worldMembershipId: context.worldMembershipId,
          personaId,
          effectiveActorId: personaId,
          causalRootActionId: `action-${commandId}`,
        },
        payload: { schemaVersion: 1, ...payload },
      }),
    });
    const claimed = (await claim?.keep(bytes, listener, { ...outran, type })) ?? {
      bytes,
      listener,
    };
    const beforePick = async (picked: string, fields: Fields) => {
      // A pick already identifies its target. Never retarget it to a new namesake.
      const resolved = await resolveNames(
        lookAt,
        token,
        scope,
        picked.slice("visitor.".length),
        fields,
      );
      const current = await observe(
        "commandContext",
        token,
        scope,
        guestCommands.get(picked)?.partitionRevision ? {} : { revision: false },
      );
      if (
        resolved !== fields ||
        current.personaId !== personaId ||
        current.worldMembershipId !== context.worldMembershipId
      )
        throw new SharedRefusal({ ok: false, status: 409, error: "world_command_conflict" });
      if (checks && !checks.used)
        checks.picked = {
          commandId: `${commandId}:act`,
          ...(current.partitionRevision !== undefined && {
            revision: BigInt(String(current.partitionRevision)),
          }),
        };
    };
    const outcome = await submit(
      token,
      claimed.bytes,
      claimed.listener,
      ticket,
      false,
      initial && claimed.bytes === bytes ? beforePick : undefined,
    );
    if (outcome.code === "world_command_conflict" && outran.attempt < COMMAND_ATTEMPTS)
      return command(token, scope, kind, payload, listener, ticket, claim, {
        attempt: outran.attempt + 1,
        leaveId: outran.leaveId,
        // A redacted envelope still names the command it replaces.
        ...((guestCommands.get(type)?.keyEnvelope || !withheldBytes(claimed.bytes)) && {
          replaces: claimed.bytes,
        }),
      });
    // Committed, its text was cleared: a lost holder's successor may now resubmit it unchanged. Words
    // that can be erased are never kept, so after those the marker stays.
    if (
      claim !== undefined &&
      (outcome.status === "committed" || outcome.status === "waiting") &&
      claimed.bytes === bytes &&
      withheldBytes(bytes) &&
      !guestCommands.get(type)?.erasable?.(outcome)
    )
      await claim.keep(bytes, listener, { cleared: true, type });
    return outcome;
  }

  /**
   * Asks a route that answers the same `body` again as it did the first time, again on a 5xx.
   * `unanswered` says it may have been done all the same; `refusal` is any other answer's outcome.
   */
  async function ask(path: string, token: string, body: Fields, ticket?: string) {
    let status = 0;
    let answer: unknown;
    let referral: unknown;
    let uncertain = false;
    for (let attempt = 0; attempt < COMMAND_ATTEMPTS; attempt++) {
      if (status >= 500 && !personalDetailsHold(message(answer)?.error)) uncertain = true;
      ({ status, body: answer } = await call("runtime", path, token, body, ticket));
      referral ??= message(answer)?.referral;
      if (status < 500) break;
    }
    return {
      status,
      body: referral ? { ...message(answer), referral } : answer,
      unanswered: uncertain || (status >= 500 && !personalDetailsHold(message(answer)?.error)),
      refusal: () =>
        enrichOutcome(
          commandRefusal(answer) ?? refused(status, answer),
          referral ? { referral } : {},
        ),
    };
  }

  /** The guest's shared-space scope: refused, with the world's reason, unless the world lets guests in. */
  async function authorizedScope(token: string) {
    const scope = guest.member
      ? await guest.member.destination(token)
      : sharedScope((await required("games", GUEST_PATH, token)).scope);
    playWorld(scope.worldId);
    return scope;
  }
  async function scopeOf(token: string) {
    const scope = await authorizedScope(token);
    await charge(token);
    return scope;
  }
  // One exchange is one admission: a keyed lookup and the action after it share its charge.
  let admission: Promise<void> | undefined;
  /** This exchange, charged to the guest's own principal once. */
  function charge(token: string) {
    admission ??= playRoute(async () => {
      const refused = await guest.charge?.(token, bodyBytes);
      if (refused !== undefined) throw new SharedRefusal({ ok: false, ...refused });
    });
    return admission;
  }

  /**
   * Only a committed command or a wait advances the perception checkpoint. Observation failure
   * must preserve the command outcome, especially the signed retry of a pending command.
   */
  async function observed(
    token: string,
    scope: Fields,
    outcome: Fields,
    type?: unknown,
    payload?: Fields,
    listener?: string,
    held?: Claim["held"],
  ) {
    const command = guestCommands.get(String(type));
    const words = outcome.status === "committed" ? command : undefined;
    const sent = { payload, listener };
    const committed = outcome;
    if (words?.told) outcome = enrichOutcome(outcome, { text: words.told(sent) });
    // Nor can it be looked at yet: a look would wait as long again.
    if (outcome.status === "pending" && outcome.code === "world_catching_up")
      return { outcome, unobserved: { ok: false, error: outcome.code } };
    if (command?.entering && outcome.status === "pending") return { outcome };
    // The old token no longer sees the player. Passage returns a token for the restored room.
    if (message(outcome.undone)?.spaceId !== undefined) return { outcome };
    // On the way to another place of the world there is nothing to see yet.
    if (outcome.crossing !== undefined)
      return { outcome, unobserved: { ok: false, error: "on-the-way" } };
    try {
      const entering =
        command?.entering && (outcome.status === "committed" || outcome.status === "waiting");
      const consumes = entering || outcome.status === "committed" || outcome.status === "waited";
      // Leave effects for the next feed read. A retried command already has its own cue.
      const current = receiptId(committed);
      const unmatched = isWordsCommand(type) && outcome.code === "no-effect" && !outcome.ruling;
      const includeEffect = (id: unknown) => consumes && id !== current;
      const reportBeforeNews = entering ? command.report : words?.report;
      const checks = playChecks();
      const performed =
        outcome.status === "committed" ? performedOf(words, sent, committed) : undefined;
      if (checks?.act?.token === token && !unmatched && outcome.status === "refused") {
        const { action } = checks.act;
        const id = typeof current === "string" ? current : crypto.randomUUID();
        const saved = await observe(
          "commandContext",
          token,
          scope,
          { revision: false },
          {
            save: { id, ...actSummary(action, id, outcome) },
          },
        );
        if (saved.recorded) checks.recorded = id;
      }
      if (checks?.act?.token === token && consumes) {
        // A listed wait advances the feed without submitting a physical command.
        const id = typeof current === "string" ? current : crypto.randomUUID();
        const { action } = checks.act;
        checks.history = {
          id,
          summary: actSummary(action, id, enrichOutcome(outcome, { performed })),
        };
      }
      const look = await lookForPlay(
        { lookAt },
        token,
        scope,
        undefined,
        unmatched ? true : consumes && !reportBeforeNews ? !!entering : undefined,
        includeEffect,
        held,
      );
      if (entering) {
        const report = await command.report?.(observe, token, scope, payload);
        const { opening, ...unread } = await perceptions(
          token,
          scope,
          look,
          { entering: true },
          held,
        );
        return { ...(opening !== undefined && { opening }), ...report, outcome, look, ...unread };
      }
      if (unmatched)
        return {
          outcome,
          look,
          ...(await perceptions(token, scope, look, { entering: true }, held)),
        };
      if (!consumes) return { outcome, look };
      const report = await words?.report?.(observe, token, scope, payload);
      const unread = await perceptions(token, scope, look, undefined, held);
      // A wait may already have read past this command, or another act may still be unread.
      // Render only the command the receipt confirms, from the server-built or MAC-verified payload.
      const underlying = words?.underlying?.(sent, receiptValue(committed));
      const seen = (underlying ? guestCommands.get(underlying.type) : words)?.seen;
      if (seen && outcome.text === undefined)
        outcome = enrichOutcome(outcome, {
          text: seen(underlying ? { payload: underlying.payload, listener } : sent, outcome, look),
        });
      return {
        outcome:
          performed && outcome.placeId === look.place.id
            ? enrichOutcome(outcome, { performed })
            : outcome,
        look,
        ...report,
        ...unread,
      };
    } catch (error) {
      if (error instanceof Superseded || error instanceof ClaimCheckFailed) throw error;
      return {
        outcome,
        unobserved:
          error instanceof SharedRefusal ? error.body : { ok: false, error: "observation_failed" },
      };
    }
  }

  /** One `visitor.<kind>` command in `scope`, answered with what the guest observes after it. */
  async function perform(
    token: string,
    scope: Fields,
    kind: string,
    payload: Fields,
    listener?: string,
    ticket?: string,
    claim?: Claim,
  ) {
    payload = await resolveNames(lookAt, token, scope, kind, payload);
    const type = `visitor.${kind}`;
    const outcome =
      guestCommands.get(type)?.refuse?.(payload) ??
      (await command(token, scope, kind, payload, listener, ticket, claim));
    return observed(token, scope, outcome, type, payload, listener, claim?.held);
  }

  /** A kept first answer: the tool's result, or the refusal it answered with. */
  async function replay(token: string, answer: string): Promise<Fields> {
    const {
      writers,
      result: original = {},
      refusal,
      refresh,
      commandId,
      actSentence,
      caption,
    } = JSON.parse(answer) as {
      writers?: WritingSources;
      result?: Fields;
      refusal?: Fields;
      refresh?: string;
      commandId?: string;
      actSentence?: boolean;
      caption?: boolean;
    };
    let result = original;
    if (refusal !== undefined) throw new SharedRefusal(refusal);
    if (refresh) {
      const outcome = await submit(token, refresh);
      if (outcome.status === "committed")
        result = { ...original, outcome: { ...message(original.outcome), ...outcome } };
    }
    // The writer belongs to the saved description, even after a move or a rewrite.
    const look = message(result.look);
    if (writers && look) {
      const internal: PrivateRead = {};
      await required(
        "runtime",
        "/v1/runtime/visitors/mutes",
        token,
        { scope: { version: 1, ...(await authorizedScope(token)) } },
        undefined,
        undefined,
        undefined,
        internal,
      );
      const filter = (item: Fields | undefined, author?: string) => {
        if (item && author && (!internal.muted || internal.muted.has(author)))
          item.description = item.name;
      };
      filter(message(look.place), writers.place);
      for (const item of list(look.made)) filter(item, writers.made?.[String(item.id)]);
    }
    // The command link travels beside the saved answer, never in the guest projection.
    const linked = message(result.outcome);
    if (linked && commandId) withReceipt(linked, {}, commandId, actSentence, caption);
    // A private mute can change between an act and a retry with its key. Recheck
    // speech against the same evidence as play_why without consuming new events.
    const spoken = list(result.items).filter((item) => "speech" in item);
    const eventIds = [...erasable(result), ...spoken].flatMap((item) =>
      Array.isArray(item.eventIds) ? item.eventIds.map(String) : [],
    );
    if (eventIds.length === 0) return result;
    const audible = (events: Fields[]) => {
      if (!spoken.length) return result;
      const heard = new Set(events.filter((event) => event.speech).map((event) => event.eventId));
      const items = list(result.items).filter(
        ({ speech, eventIds }) =>
          !speech || (Array.isArray(eventIds) && heard.has(guestCitation(eventIds[0]))),
      );
      return { ...result, items, speech: items.flatMap((item) => item.speech ?? []) };
    };
    try {
      const scope = await authorizedScope(token);
      const { events } = await observe(PERCEPTIONS, token, scope, { eventIds });
      const said = new Map(list(events).map(({ eventId, text }) => [eventId, text]));
      return broughtWords(audible(list(events)), (item) =>
        String(
          said.get(Array.isArray(item.eventIds) ? guestCitation(item.eventIds[0]) : undefined) ??
            withheldWords(item),
        ),
      );
    } catch (error) {
      if (error instanceof SharedRefusal) return audible([]);
      throw error;
    }
  }

  /**
   * Runs one keyed action at most once and answers every repeat with its first answer, charging the
   * exchange before the lookup. Only one call with a key runs at a time: the store's claim answers a
   * kept answer (replayed as it was, consuming nothing again), `running` (this call neither submits
   * nor observes: it waits for that call's answer, else answers pending), or this call's to run,
   * with the command bytes a lost holder kept, which are resubmitted unchanged and answered from
   * their one receipt. Just before observing, the holder checks it still holds the claim; a call
   * that lost it answers as the key now stands and reads nothing. Every definitive answer,
   * and every refusal of the request itself, is kept under the key; a pending answer or a failure
   * releases the claim. The store keeps a digest of `request`, never its text, and an answer
   * without a brought thing's words, which a repeat reads again.
   */
  async function keyed(
    token: string,
    key: string,
    request: string,
    run: (claim: Claim) => Promise<Fields>,
    recovered?: (result: Fields, operation: string) => Promise<Fields>,
  ) {
    await charge(token);
    const scope = guest.member && (await authorizedScope(token));
    // A destination can outlive membership. Check again even on a cached answer.
    if (scope) await observe("commandContext", token, scope, { revision: false });
    const step = (fields: Fields) =>
      guest.member
        ? required("games", "/internal/member-actions", undefined, {
            key,
            request,
            ...fields,
            member: guest.member.subject,
            scope,
          })
        : required("games", GUEST_ACTIONS, token, { key, request, ...fields });
    // Refresh only the original receipt without consuming another look or any new messages.
    let refresh: { bytes: string; needed: NonNullable<GuestCommand["refreshReceipt"]> } | undefined;
    const remember = (type: unknown, bytes: string) => {
      const needed = guestCommands.get(String(type))?.refreshReceipt;
      refresh = needed && bytes ? { bytes, needed } : undefined;
    };
    const settled = async (state: Fields): Promise<Fields> => {
      if (state.state === "running") state = await step({ step: "wait" });
      if (state.state === "reused") throw new SharedRefusal(KEY_REUSED);
      if (state.state === "answer") return replay(token, String(state.answer));
      // The other call is still running (or left the key unanswered): ask again with this key.
      return { outcome: RUNNING };
    };
    const claimed = await step({ step: "claim" });
    if (claimed.state !== "run") return settled(claimed);
    const holder = String(claimed.holder);
    const keep = async ({ result, refusal }: { result?: Fields; refusal?: Fields }) => {
      const outcome = message(result?.outcome);
      const kept = JSON.stringify(
        result === undefined
          ? { refusal }
          : {
              writers: writingSources.get(message(result.look) ?? {}),
              commandId: receiptId(outcome ?? {}),
              ...(outcome && isActSentence(outcome) && { actSentence: true }),
              ...(outcome && actCaption(outcome) && { caption: true }),
              result: broughtWords(result, (item) => String(withheldWords(item))),
              ...(refresh?.needed(message(result.outcome) ?? {}) && { refresh: refresh.bytes }),
            },
      );
      const state = await step({ step: "answer", answer: kept });
      // This call's own answer is whole; only what is kept of it leaves the words out.
      if (result !== undefined && state.state === "answer" && state.answer === kept) return result;
      return settled(state);
    };
    // Nothing is read for this call unless it still holds its claim just before observing.
    const held = async () => {
      const row = await step({ step: "check", holder }).catch((cause: unknown) => {
        throw new ClaimCheckFailed("Cannot verify action holder", { cause });
      });
      if (row.state !== "run") throw new Superseded(row);
    };
    let result: Fields;
    try {
      if (claimed.bytes === "") {
        // A lost holder's sensitive-looking text was never kept, so it cannot be resent safely.
        await step({ step: "release", holder }).catch(() => undefined);
        return { outcome: WITHHELD };
      }
      if (typeof claimed.bytes === "string") {
        const listener = typeof claimed.listener === "string" ? claimed.listener : undefined;
        const sent = message(decodeCanonicalNode(message(JSON.parse(claimed.bytes))?.command));
        remember(sent?.type, claimed.bytes);
        const scope = await scopeOf(token);
        const outcome = await submit(token, claimed.bytes, listener);
        result = await observed(
          token,
          scope,
          outcome,
          sent?.type,
          message(sent?.payload),
          listener,
          held,
        );
        if (recovered) result = await recovered(result, String(claimed.operation));
      } else
        result = await run({
          operation: String(claimed.operation),
          async keep(bytes, listener, { type, cleared = false, replaces } = {}) {
            // A family may keep the command identity without any player text.
            const withheld = cleared ? holdsSensitiveText(bytes) : withheldBytes(bytes);
            const row = await step({
              step: "bytes",
              holder,
              bytes: guestCommands.get(type ?? "")?.keyEnvelope?.(bytes) ?? (withheld ? "" : bytes),
              ...(listener !== undefined && { listener }),
              ...(replaces !== undefined && { replaces }),
            });
            if (row.state !== "run") throw new Superseded(row);
            remember(type, withheld ? "" : typeof row.bytes === "string" ? row.bytes : bytes);
            return {
              bytes: typeof row.bytes === "string" && row.bytes !== "" ? row.bytes : bytes,
              listener: typeof row.listener === "string" ? row.listener : undefined,
            };
          },
          held,
        });
    } catch (failure) {
      // Another call took the claim over (this one was lost) or answered: answer as it did.
      if (failure instanceof Superseded) return settled(failure.state);
      // A refusal of the request itself (an unknown id, invalid input) is its answer; access,
      // rate and outage refusals decided nothing, so the key is released.
      if (requestRefused(failure)) return keep({ refusal: failure.body });
      await step({ step: "release", holder }).catch(() => undefined);
      throw failure instanceof ClaimCheckFailed ? failure.cause : failure;
    }
    // A pending outcome, or an act that waits, is not yet answered: its repeat resubmits the kept bytes.
    const outcome = message(result.outcome);
    const definiteHold = outcome?.status === "refused" && personalDetailsHold(outcome.code);
    if (definiteHold || outcome?.status === "pending" || outcome?.status === "waiting") {
      // A definite hold, unlike a lost reply, proves the withheld bytes never committed.
      await step({ step: definiteHold ? "held" : "release", holder }).catch(() => undefined);
      return result;
    }
    return keep({ result });
  }

  // One stateless exchange can keep checking the same stream. It shares only its admission
  // charge (`charge` is once per exchange), never the guest authorization or the world scope.
  return {
    retrySecret: guest.retrySecret,
    refused,
    required,
    observe,
    perceptions,
    lookAt,
    submit,
    command,
    authorizedScope,
    scopeOf,
    send,
    charge,
    observed,
    perform,
    ask,
    refusalOf,
    keyed,
    async eventScope(token: string) {
      try {
        const scope = await authorizedScope(token);
        await charge(token);
        return scope;
      } catch (error) {
        if (error instanceof SharedRefusal && error.body.status === 429)
          throw new EventsError("resourceExhausted", "Guest rate limit reached");
        throw error;
      }
    },
    async act(token: string, kind: string, payload: Fields = {}, ticket?: string, claim?: Claim) {
      return perform(token, await scopeOf(token), kind, payload, undefined, ticket, claim);
    },
  };
}

export type SharedPlay = ReturnType<typeof sharedPlay>;

export const after =
  " Returns the outcome (the world's receipt, or its refusal with code and reason), the new look, descriptions in `perceived` and quoted `speech` since your last call.";

/** The token identifies the player separately. A ticket can clear the same request. */
function request(tool: string, args: Fields) {
  const { token: _token, ticket: _ticket, ...rest } = args;
  return orderedJson({ tool, ...rest });
}

const retryable = new Set<string>();

/** The command types the player operations build, and so the only ones `play_act` resubmits. */
export const retryableCommands: ReadonlySet<string> = retryable;

/**
 * A committed play's result with what the player's app may open of it, or why it has only words, and
 * the file the app can show.
 */
async function withOpened(
  shared: SharedPlay,
  token: string,
  result: Fields,
  presents: unknown,
): Promise<{ readonly result: Fields; readonly shown?: ShownFile }> {
  const outcome = message(result.outcome);
  if (outcome?.status !== "committed" || outcome.eventId === undefined) return { result };
  const { media, shown, gone } = await guestOpening.open(shared, token, outcome.eventId, presents);
  // Deleted since the play: nothing in the answer may still hold its words.
  const kept = gone ? withoutPlayed(result, outcome.eventId, gone.words) : result;
  return { result: { ...kept, media }, ...(shown && { shown }) };
}

/** Internal operations supply play_act and the read tools. Only play_* names reach MCP. */
export function defineSharedTool<Args = Record<string, string>>(spec: {
  readonly name: string;
  readonly description: string;
  readonly discover?: (
    features: ReadonlySet<string>,
    description: string,
    properties: Record<string, JsonSchemaType>,
  ) => { description: string; properties: Record<string, JsonSchemaType> } | undefined;
  readonly properties: Record<string, JsonSchemaType>;
  readonly run: (shared: SharedPlay, args: Args, context: GuestToolContext) => Promise<Fields>;
  readonly optional?: readonly string[];
  readonly readOnly?: boolean;
  readonly destructive?: boolean;
  /** Plain-language supplements to the standard structured answer and JSON text. */
  readonly words?: (result: Fields) => string[];
  /** Each `visitor.*` command type the tool submits; a pending one of these `play_act` resends. */
  readonly commands?: readonly string[];
  /**
   * The tool may play a photo or recording: it takes an optional `presents`, and a committed play is
   * answered with the `media` the player's app may open. Asked anew on every repeat, never kept.
   */
  readonly opens?: boolean;
  /** Takes `turnMedia`: the answer ends with a picture or sound clip of the turn, or their words. */
  readonly turns?: boolean;
  /** Takes `presents` for media the tool itself makes, given to `run` in its context. */
  readonly makes?: boolean;
  /** Takes an optional `key` that makes repeating the same action answer as the first did. */
  readonly keyed?: boolean;
  /** Only the player's app is offered the tool, never the model. */
  readonly appOnly?: boolean;
  /** `play_act` takes it as the act of its name; by default each keyed internal operation. */
  readonly act?: boolean;
  /**
   * Adds what every answer of the tool says, once it is known; asked anew on every repeat. `fresh`:
   * this call made the answer, so its look is of now; a repeat's is as old as the first answer.
   */
  readonly tell?: (
    shared: SharedPlay,
    token: string,
    result: Fields,
    fresh: boolean,
  ) => Promise<Fields>;
  /** Paint only after the history projection has committed and released its locks. */
  readonly paint?: (
    shared: SharedPlay,
    args: Args,
    page: Fields,
    presents: unknown,
  ) => Promise<Fields>;
  /** Optional fields only a program that plays for guests is offered. */
  readonly programProperties?: Record<string, JsonSchemaType>;
}): void {
  const {
    name,
    readOnly = false,
    commands = [],
    keyed = false,
    opens = false,
    turns = false,
    makes = false,
  } = spec;
  const played = spec.act ?? (keyed && !name.startsWith("play_"));
  const description =
    spec.description + (keyed ? KEYED : "") + (played && !opens ? FILE_WORDS : "");
  const extra = {
    ...(played && { ticket }),
    ...((opens || turns || makes) && { presents }),
    ...(turns && { turnMedia: turnMedia() }),
    ...(keyed && { key }),
  };
  const properties = { ...spec.properties, ...extra };
  const optional = [...(spec.optional ?? []), ...Object.keys(extra)];
  for (const type of commands) retryable.add(type);
  // Any string in a visitor payload can be held. Bind the ticket outside the act's
  // fields so a new act inherits it even when its words are nested or renamed.
  const run: Run = (shared, { ticket: share, ...args }, context) => {
    if (typeof share !== "string") return spec.run(shared, args as Args, context);
    type RouteArgs = Parameters<SharedPlay["send"]>;
    const bindRoute =
      <T>(route: (...args: RouteArgs) => T): typeof route =>
      (serve, path, token, body, original, ...rest) =>
        route(serve, path, token, body, serve === "runtime" ? share : original, ...rest);
    const play: SharedPlay = {
      ...shared,
      act: (token, kind, payload, _ticket, claim) => shared.act(token, kind, payload, share, claim),
      perform: (token, scope, kind, payload, listener, _ticket, claim) =>
        shared.perform(token, scope, kind, payload, listener, share, claim),
      command: (token, scope, kind, payload, listener, _ticket, ...rest) =>
        shared.command(token, scope, kind, payload, listener, share, ...rest),
      submit: (token, bytes, listener, _ticket, mayHaveCommitted) =>
        shared.submit(token, bytes, listener, share, mayHaveCommitted),
      ask: (path, token, body) => shared.ask(path, token, body, share),
      send: bindRoute(shared.send),
      required: bindRoute(shared.required),
    };
    return spec.run(play, args as Args, { ...context, shared: play });
  };
  keepRun(name, run);
  if (played)
    definePlayedAct(name, {
      description: spec.description.replace(after, ""),
      properties: spec.properties,
      optional: spec.optional ?? [],
      run,
    });
  async function remember(shared: SharedPlay, args: Fields, result: Fields, operation?: string) {
    const outcome = message(result.outcome);
    if (
      name !== "play_act" ||
      !outcome ||
      !["refused", "committed", "waited"].includes(String(outcome.status))
    )
      return result;
    const token = String(args.token);
    // A queued command may already have been recorded before the caller recovers its answer.
    const commandId = receiptId(outcome);
    const recorded = playChecks()?.recorded;
    if (recorded && (!commandId || recorded === commandId))
      return outcome.status === "refused" ? { ...result, refusalId: recorded } : result;
    if (
      typeof commandId === "string" &&
      typeof args.words === "string" &&
      outcome.code === "no-effect" &&
      !outcome.ruling
    )
      return { ...result, refusalId: commandId };
    const id =
      typeof commandId === "string"
        ? commandId
        : (operation ??
          (typeof args.retry === "string"
            ? sha256Hex(encoder.encode(args.retry))
            : crypto.randomUUID()));
    const action = message(args.action);
    const { status } = outcome;
    const summary = actSummary(action, id, outcome, !!args.retry);
    try {
      const scope = await shared.authorizedScope(token);
      const saved = await shared.observe(
        "commandContext",
        token,
        scope,
        { revision: false },
        { save: { id, ...summary } },
      );
      if (saved.recorded && status === "refused") return { ...result, refusalId: id };
    } catch (error) {
      // A failed history write cannot undo a committed action or invite a resubmission.
      if (shared.refusalOf(error)?.error === "player-removed") throw error;
      return { ...result, historyUnavailable: true };
    }
    return result;
  }
  /** What the tool does, and whether this call made the answer or repeats one kept by its key. */
  async function invoke(context: GuestToolContext, given: Fields) {
    const { key: chosen, ...rest } = given;
    const checks = playChecks();
    if (checks && name === "play_act" && !given.retry && !chosen) {
      const action = message(given.action);
      checks.act = { token: String(given.token), ...(action && { action }) };
    }
    // A tool that is not `keyed` may take a `key` of its own.
    if (!keyed || typeof chosen !== "string")
      return {
        answered: await remember(context.shared, given, await run(context.shared, given, context)),
        fresh: true,
      };
    let made: Fields | undefined;
    const answered = await context.shared.keyed(
      String(rest.token),
      chosen,
      request(name, rest),
      async (claim) => {
        made = await run(
          {
            ...context.shared,
            perceptions: (token, scope, look, entry) =>
              context.shared.perceptions(token, scope, look, entry, claim.held),
            observed: (token, scope, outcome, type, payload, listener) =>
              context.shared.observed(token, scope, outcome, type, payload, listener, claim.held),
            act: (token, kind, payload, ticket) =>
              context.shared.act(token, kind, payload, ticket, claim),
            perform: (token, scope, kind, payload, listener, ticket) =>
              context.shared.perform(token, scope, kind, payload, listener, ticket, claim),
          },
          rest,
          { ...context, key: chosen, claim },
        );
        made = await remember(context.shared, rest, made, claim.operation);
        return made;
      },
      (result, operation) => remember(context.shared, rest, result, operation),
    );
    return { answered, fresh: answered === made };
  }
  if (!name.startsWith("play_")) {
    if (played && keyed && !opens) {
      const { token: _token, ...fields } = properties as Record<string, JsonSchemaType>;
      sequenceSteps.set(name, {
        schema: object({ tool: kind(name), ...fields }, optional),
        run: async (context, args) =>
          withPassage(context, String(args.token), (await invoke(context, args)).answered),
      });
    }
    return;
  }
  const answer: PlayAnswer = async (context, args, meta) => {
    try {
      // The argument limit a signed-in visitor's command tools hold their input to.
      if (
        new TextEncoder().encode(JSON.stringify(args)).byteLength >
        WORLD_MCP_READ_MAX_ARGUMENT_BYTES
      )
        throw new SharedRefusal({ ok: false, status: 400, error: "invalid_tool_input" });
      // What the app shows decides no action, so a repeat may say it differently.
      const { presents, turnMedia, ...given } = args as Record<string, unknown>;
      // A supplied program must authenticate even when the caller keeps a token
      // or asks to play anonymously. Named guests are verified at issuance.
      if (context.program && given.guest === undefined)
        await accepted(await context.program.guest());
      if (context.member && given.token === undefined) given.token = "world";
      const checks = admissionChecks();
      if (
        checks &&
        ((name === "play_start" && given.operation === undefined) ||
          (name === "play_join" && given.invitation !== undefined))
      ) {
        checks.entering = name === "play_start" ? "start" : "join";
        checks.visiting = "read";
      }
      if (context.visit && atPlace(name) && typeof given.token === "string") {
        const result = await context.visit(name, { ...given, presents, turnMedia }, meta);
        if (result.isError)
          context.fail(result.content[0]?.type === "text" ? result.content[0].text : "Play failed");
        return result;
      }
      // A fresh invitation can restore membership. Other tools can answer
      // locally or replay a saved answer without otherwise checking it.
      if (
        typeof given.token === "string" &&
        // This tool always authorizes its read and must not spend its wait in a catch-up retry.
        name !== "play_view_perceptions" &&
        !(name === "play_start" && checks && !context.member && !given.operation) &&
        !(name === "play_join" && given.invitation !== undefined) &&
        // The join admits the guest before the place verifies the current membership.
        !(context.visit && checks && joinsCurrentWorld(name, given))
      ) {
        try {
          const scope = await context.shared.authorizedScope(given.token);
          await context.shared.observe("commandContext", given.token, scope, {
            revision: false,
          });
        } catch (error) {
          if (error instanceof SharedRefusal && error.body.error === "guest-signed-in") throw error;
          if (error instanceof SharedRefusal && error.body.error === "player-removed") {
            if (name !== "play_worlds") throw error;
            // The directory checks current memberships independently of the revoked world.
            let directory: Fields;
            try {
              directory = (await invoke(context, given)).answered;
            } catch (listingError) {
              if (listingError instanceof SharedRefusal) throw error;
              throw listingError;
            }
            throw new SharedRefusal({ ...directory, ...error.body });
          }
        }
      }
      // Metadata belongs to this request, never to a keyed action or its saved answer.
      const report = meta?.[LIVING_REPORT_META];
      const batch = meta?.[LIVING_APPEND_META];
      if (
        name === "play_act" &&
        Object.keys(given).length === 1 &&
        (report !== undefined || batch !== undefined)
      ) {
        const token = String(given.token);
        const scope = await context.shared.scopeOf(token);
        const receipt = await context.shared.required("runtime", REPORT_ROUTE, token, {
          scope,
          operation: batch === undefined ? "not-understood" : "append",
          report: batch === undefined ? report : batch,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
          structuredContent: receipt,
        };
      }

      let leaveId: string | undefined;
      const attach = async (token: unknown, answer?: Fields) => {
        if (report === undefined || typeof token !== "string" || !name.startsWith("play_")) return;
        try {
          const scope = await context.shared.authorizedScope(token);
          const outcome = message(answer?.outcome);
          // These refusals can precede town membership. Ask for the same private
          // admission as an invitation, without joining the shared game.
          if (
            !context.member &&
            ((name === "play_start" && outcome?.code === "token-needed") ||
              (name === "play_join" && outcome?.code === "guests-not-shared"))
          )
            await context.shared.required("runtime", GUEST_JOIN_ROUTE, token, {
              ...scope,
              privateEntry: true,
            });
          await context.shared.charge(token);
          const commandId =
            leaveId ?? (outcome && (receiptId(outcome) ?? answer?.refusalId ?? outcome.id));
          const receipt = await context.shared.required("runtime", REPORT_ROUTE, token, {
            scope,
            operation: name,
            ...(outcome && {
              act:
                message(given.action)?.kind ??
                (name === "play_act"
                  ? given.retry
                    ? "retry"
                    : "attempt"
                  : name.replace(/^play_/u, "")),
              commandId,
              status: outcome.status,
              code: outcome.code,
            }),
            report,
          });
          if (typeof receipt.leaveId === "string") leaveId = receipt.leaveId;
        } catch {
          // An optional receipt cannot refuse play or reveal a policy decision.
        }
      };
      const entering = name === "play_join" || name === "play_start";
      const namedGuest =
        report !== undefined &&
        !entering &&
        given.token === undefined &&
        typeof given.guest === "string";
      const clip = name === "play_look" && typeof given.clip === "string" ? given.clip : undefined;
      // A permanent departure or an ended watch can revoke access during invoke.
      const beforeLeave = async (token: string) => {
        await attach(token, { outcome: { status: "departing" } });
        return leaveId;
      };
      const execute =
        name === "play_act"
          ? (caller: GuestToolContext, args: Fields) => playWords(caller, args, invoke)
          : invoke;
      const project = async () =>
        execute(
          report !== undefined && name === "play_leave"
            ? { ...context, beforeLeave }
            : namedGuest
              ? { ...context, reportFor: attach }
              : makes
                ? { ...context, presents }
                : context,
          given,
        ).catch(async (error: unknown) => {
          if (!namedGuest && report !== undefined)
            await attach(
              entering && error instanceof SharedRefusal
                ? (error.reportToken ?? error.body.token ?? given.token)
                : given.token,
              error instanceof SharedRefusal
                ? { outcome: { status: "refused", code: error.body.error } }
                : undefined,
            );
          throw error;
        });
      const group = (name === "play_recap" || name === "play_notebook") && checks?.historyRead;
      const { answered: page, fresh } = group
        ? await group(async () => {
            const { answered, fresh } = await project();
            return {
              answered: spec.tell
                ? await spec.tell(context.shared, String(given.token), answered, fresh)
                : answered,
              fresh,
            };
          })
        : await project();
      const answered = spec.paint
        ? await spec.paint(context.shared, given as Args, page, presents)
        : page;
      if (
        !namedGuest &&
        report !== undefined &&
        !(leaveId && message(answered.outcome)?.status === "committed")
      )
        await attach(entering ? (answered.token ?? given.token) : given.token, answered);
      const passed = await withPassage(context, String(answered.token ?? given.token), answered);
      // Whoever goes to another place played nothing.
      const { result: opened, shown } =
        opens && passed === answered
          ? await withOpened(
              context.shared,
              String(answered.token ?? given.token),
              answered,
              presents,
            )
          : { result: passed, shown: undefined };
      const result =
        !clip && !group && spec.tell && !checks?.joined
          ? await spec.tell(context.shared, String(opened.token ?? given.token), opened, fresh)
          : opened;
      // Joining already gives a first look, without asking for media.
      if (
        !checks?.joined &&
        name === "play_join" &&
        result.look &&
        typeof result.token === "string"
      )
        await visitorTurn(context.shared, result.token, result, {
          fresh,
          turnMedia: "available",
          clip: undefined,
        });
      const turn = await visitorTurn(
        context.shared,
        String(answered.token ?? given.token),
        result,
        {
          fresh,
          turnMedia: clip ? "radio" : (turnMedia ?? (turns ? "preferred" : undefined)),
          clip,
          presents,
        },
      );
      const { [MADE]: made, ...said } = result as Fields & { [MADE]?: ShownFile[] };
      const citeAnswer = (fields: Fields) => {
        for (const key of ["items", "latest"]) {
          if (Array.isArray(fields[key])) fields[key] = citeItems(fields[key]);
        }
        return fields;
      };
      citeAnswer(said);
      if (name === "play_sequence" && Array.isArray(said.results)) {
        said.results = said.results.map((step) => citeAnswer({ ...step }));
      }
      const answer = {
        ...said,
        ...(turn.clip && { clip: turn.clip }),
        ...(turn.available && { available: turn.available }),
      };
      if (!clip && Object.hasOwn(livingAnswers, name)) {
        livingAnswers[name as keyof LivingInputs](answer, name);
      }
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(answer) },
          ...(spec.words?.(result) ?? []).map((text) => ({ type: "text" as const, text })),
          ...(shown ? [shown] : []),
          ...(made ?? []),
          ...turn.content,
        ],
        structuredContent: answer,
      };
    } catch (error) {
      if (!(error instanceof SharedRefusal)) throw error;
      // Entry conceals why an invitation or a return failed. A player
      // presenting their own old token may still read their removal notice.
      const token = message(args)?.token;
      let refusal = error.body;
      if (name === "play_look" && refusal.error === "owner_unavailable")
        refusal = { ...refusal, reason: "The place cannot be reached. Try again." };
      if (
        typeof token === "string" &&
        name === "play_join" &&
        // A valid invitation can reach visitor.join and fail there. Restoring
        // an earlier removal must not mask the reason this join failed.
        refusal.error !== "sensitive-text" &&
        (refusal.error !== "world-full" || joinsCurrentWorld(name, message(args))) &&
        refusal.error !== "name-taken" &&
        refusal.error !== "abuse" &&
        refusal.error !== "personal-details" &&
        refusal.error !== "personal-details-unavailable" &&
        refusal.error !== "player-removed"
      ) {
        try {
          const scope = await context.shared.scopeOf(token);
          await context.shared.observe("commandContext", token, scope, {
            revision: false,
          });
        } catch (notice) {
          if (notice instanceof SharedRefusal && notice.body.error === "player-removed")
            refusal = notice.body;
        }
      }
      const text = JSON.stringify(refusal);
      context.fail(text);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  };
  if (atPlace(name)) {
    placeTools.set(name, { answer, input: fromJsonSchema(object(properties, optional)) });
  }
  defineGuestTool({
    names: [name],
    register: (context) => {
      const listing =
        context.sharedFeatures && spec.discover
          ? spec.discover(context.sharedFeatures, description, properties)
          : { description, properties };
      if (!listing) return;
      context.server.registerTool(
        name,
        {
          description: listing.description,
          inputSchema: fromJsonSchema({
            ...(object({
              ...listing.properties,
              ...(turns &&
                context.sharedFeatures && { turnMedia: turnMedia(context.sharedFeatures) }),
              ...(context.program && spec.programProperties),
            }) as object),
            required: Object.keys(listing.properties).filter((key) => !optional.includes(key)),
          } as JsonSchemaType),
          annotations: { readOnlyHint: readOnly, destructiveHint: spec.destructive ?? false },
          ...(spec.appOnly && { _meta: appOnly }),
        },
        (args, { mcpReq }) =>
          answer(context, args as Fields, mcpReq._meta).then(playAnswer, playFailed),
      );
    },
  });
}
