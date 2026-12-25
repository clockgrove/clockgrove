import { validSpeechText } from "@clockgrove/application";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import { SignJWT } from "jose";
import { nowDate } from "../clock.js";
import { GUEST_PATH, GUEST_PERCEPTIONS_ROUTE, GUEST_TALK_ROUTE } from "../guest-shared.js";
import { NO_LINK } from "../media-open.js";
import { PERSONAL_DETAILS_HEADER } from "../personal-details.js";
import { GUEST_RETRY_MS } from "../private-game-store.js";
import { refereeWord } from "../private-game-view.js";
import { findSensitiveText, stringLeaves } from "../sensitive-text.js";
import { WORLD_MCP_READ_MAX_ARGUMENT_BYTES } from "../world-mcp-reads.js";
import { defineGuestTool, type GuestTool, type GuestToolContext } from "./registry.js";
import { type Fields, KEY_REUSED, KEYED, key, list, message, object, presents } from "./schema.js";

/** A personal-details answer: the command was held before anything was kept. */
function personalDetailsHold(body: unknown) {
  const error = message(body)?.error;
  return error === "personal-details" || error === "personal-details-unavailable";
}

/**
 * Text the runtime may refuse as sensitive, or that the personal-details judge has not yet cleared
 * (every string the command's payload carries: speech, an emote, a whisper, an exit, a name or
 * description, an id the caller chose), is never kept before its answer: an empty marker stands in,
 * and a lost holder answers pending.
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

const WORDS_WITHHELD = "What was shown or played here can't be read any more.";
const brought = (result: Fields) =>
  list(result.items).filter(({ category }) => category === "brought");

/**
 * `result` with each brought thing's words, in item order, given by `words`. Those words can be
 * erased, so a kept answer never holds them: a repeat reads them again, while they last.
 * `perceived` ends with the descriptions of the items that aren't speech, in item order, so each
 * brought line is known by its item, never by what it says.
 */
function broughtWords(result: Fields, words: (item: Fields) => string): Fields {
  const items = brought(result);
  if (items.length === 0) return result;
  const given = new Map(items.map((item) => [item, words(item)]));
  const perceived = Array.isArray(result.perceived) ? result.perceived : [];
  const described = list(result.items).filter((item) => !("speech" in item));
  const before = perceived.length - described.length;
  return {
    ...result,
    perceived: perceived.map((line, index) => {
      const item = described[index - before];
      return (item && given.get(item)) ?? line;
    }),
    items: list(result.items).map((item) =>
      given.has(item) ? { ...item, text: given.get(item) } : item,
    ),
  };
}

/** A refusal shared play answers as the tool's error: the status, code and the world's own reason. */
export class SharedRefusal extends Error {
  constructor(readonly body: Fields) {
    super("shared play refused");
  }
}

async function parsed(response: Response): Promise<unknown> {
  const raw = await response.text();
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** The shared space's browser scope, as every runtime visitor route takes it. */
export function sharedScope(value: unknown): Fields {
  const { tenantId, worldId, timelineId, spaceId } = message(value) ?? {};
  return { tenantId, worldId, timelineId, spaceId };
}

/** A shared refusal for a world that does not let guests in: no private games, or no opt-in. */
export const NOT_SHARED = {
  ok: false,
  status: 403,
  error: "guests-not-shared",
  reason: "This world does not let guests join its shared space.",
};

/** A player reads the world's words, never how it rules (a referee, its model or budget). */
function plain(code: unknown, reason: unknown) {
  return (
    refereeWord(code) ??
    (typeof reason === "string" && /\b(referee|budget|model)s?\b/iu.test(reason)
      ? refereeWord("referee-unavailable")
      : reason)
  );
}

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
    return { status: "refused", code: refusal.code, reason: plain(refusal.code, refusal.reason) };
  if (value?.status !== "denied") return undefined;
  return {
    status: "refused",
    code: value.reasonCode,
    reason: plain(value.reasonCode, value.reason),
  };
}

/** Attempts of one command's exact bytes while the runtime answers 5xx (its retry rule). */
const COMMAND_ATTEMPTS = 3;
export const RETRY_TYPE = "clockgrove-guest-retry+jwt";
// Five minutes for the client to recover a timed-out answer, without an indefinite replay window.
const RETRY_SECONDS = GUEST_RETRY_MS / 1000;
export const encoder = new TextEncoder();
export const retrySubject = (token: string) => sha256Hex(encoder.encode(token));
const GUEST_ACTIONS = "/internal/guest-actions";

/** A keyed action's claim, held by the one call that runs it. */
export interface Claim {
  /**
   * Stores the command bytes before they are submitted; answers the bytes to submit. `cleared`
   * keeps them after their text was committed, in place of the marker kept before.
   */
  keep(
    bytes: string,
    listener?: string,
    cleared?: boolean,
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
  readonly games?: ((request: Request) => Promise<Response>) | undefined;
  readonly runtime?: ((request: Request) => Promise<Response>) | undefined;
  readonly charge?:
    | ((
        token: string,
        bodyBytes: number,
      ) => Promise<{ readonly status: number; readonly error: string } | undefined>)
    | undefined;
  readonly retrySecret?: string | undefined;
}

/**
 * Shared play: the guest token is the private-game guest identity of a world that lets guests into
 * its shared space, and every move is the runtime's own visitor command for that identity. Each
 * call is charged to the guest's own MCP budgets (`charge`, `bodyBytes` of this exchange).
 */
export function sharedPlay(guest: SharedGuest, origin: string, bodyBytes: number) {
  async function call(
    serve: "games" | "runtime",
    path: string,
    token?: string,
    body?: unknown,
    ticket?: string,
  ) {
    const headers = new Headers({ "content-type": "application/json" });
    if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
    if (ticket !== undefined) headers.set(PERSONAL_DETAILS_HEADER, ticket);
    const handler = serve === "games" ? guest.games : guest.runtime;
    if (handler === undefined) throw new SharedRefusal(NOT_SHARED);
    const response = await handler(
      new Request(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );
    return { status: response.status, ok: response.ok, body: await parsed(response) };
  }
  async function required(...args: Parameters<typeof call>): Promise<Fields> {
    const { ok, status, body } = await call(...args);
    const value = message(body);
    if (ok && value !== undefined) return value;
    throw new SharedRefusal({
      ok: false,
      status,
      error: value?.error ?? value?.code ?? body,
      ...(typeof value?.category === "string" && { category: value.category }),
      ...(value?.reason !== undefined && { reason: value.reason }),
    });
  }
  const observe = (path: string, token: string, scope: Fields, extra: Fields = {}) =>
    required("runtime", path, token, { version: 1, ...scope, ...extra });

  async function perceptions(token: string, scope: Fields) {
    const read = await observe(GUEST_PERCEPTIONS_ROUTE, token, scope);
    return {
      perceived: Array.isArray(read.perceived) ? read.perceived.map(String) : [],
      speech: list(read.speech),
      items: read.items,
    };
  }

  function placeActions(placeId: unknown) {
    return [
      { kind: "look", placeId },
      { kind: "wait", placeId },
    ];
  }

  async function lookAt(token: string, scope: Fields, placeId?: string) {
    const seen = await observe("/v1/runtime/visitors/look", token, scope);
    if (placeId !== undefined && placeId !== seen.spaceId)
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "unknown-id",
        reason: "That is not your current place.",
      });
    const exits = list(seen.exits);
    const people = list(seen.people).map(({ id, name, kind }) => ({ id, name, kind }));
    const residents = list(seen.residents).map(({ id, name }) => ({ id, name }));
    // Only the exits a move would be accepted through now: a visible way may still be closed.
    const enterable = new Set(Array.isArray(seen.enterable) ? seen.enterable : []);
    const visible = new Set(exits.map(({ name }) => name));
    return {
      place: { id: seen.spaceId, name: seen.name, description: seen.description },
      exits: [
        ...exits.map(({ name, destination, to }) => ({ id: name, name: destination, to })),
        ...[...enterable].filter((id) => !visible.has(id)).map((id) => ({ id })),
      ],
      things: list(seen.entities).map(({ id, name, description }) => ({ id, name, description })),
      ...(Array.isArray(seen.made) && {
        made: list(seen.made).map(({ id, name, description }) => ({ id, name, description })),
      }),
      ...(Array.isArray(seen.proposals) && {
        proposals: list(seen.proposals).map(({ id, settingId, optionId, yes, no }) => ({
          id,
          settingId,
          optionId,
          yes,
          no,
        })),
      }),
      people,
      ...(residents.length > 0 && { residents }),
      actions: [
        ...[...enterable].map((exit) => ({ kind: "go", exit })),
        { kind: "say" },
        { kind: "attempt" },
        { kind: "emote" },
        ...people.map(({ id }) => ({ kind: "whisper", personId: id })),
        ...residents.map(({ id }) => ({ kind: "talk", personId: id })),
        { kind: "wait" },
        ...placeActions(seen.spaceId),
      ],
    };
  }

  /**
   * Submits one command's exact bytes, again on a 5xx as the runtime asks (same command id, same
   * envelope), and answers it as an outcome. Still unanswered, the outcome is `pending` with a
   * `retry` that `shared_retry` resubmits unchanged, so a repeat can never apply it twice.
   */
  async function submit(
    token: string,
    bytes: string,
    listener?: string,
    ticket?: string,
    mayHaveCommitted = false,
  ) {
    if (!guest.retrySecret)
      throw new SharedRefusal({ ok: false, status: 503, error: "retry-unavailable" });
    let status = 0;
    let body: unknown;
    // An attempt answered by neither a receipt nor a personal-details hold may still commit
    // (`owner_mailbox_timeout`), so a later hold is no answer for this command. A retry token
    // carries this from the call that issued it.
    let uncertain = mayHaveCommitted;
    for (let attempt = 0; attempt < COMMAND_ATTEMPTS; attempt++) {
      if (status >= 500 && !personalDetailsHold(body)) uncertain = true;
      try {
        ({ status, body } = await call("runtime", "/v1/runtime/commands", token, bytes, ticket));
      } catch (error) {
        if (error instanceof SharedRefusal) throw error;
        status = 503;
        body = { error: "runtime_unreachable" };
      }
      if (status < 500) break;
    }
    // A retry token is readable, so text holding a sensitive-looking detail is never put in one.
    const unkept = {
      status: "pending",
      reason:
        "The world has not answered whether this happened, and this text is not kept for a retry. Look before trying again; repeating the action could do it twice.",
    };
    const retry = async (code: unknown) => ({
      status: "pending",
      code,
      reason:
        "The world has not answered whether this happened. Pass retry to shared_retry to ask again; repeating the action could do it twice.",
      // Every retry follows an attempt that may have committed; the token says so.
      retry: await new SignJWT({ bytes, listener, uncertain: true })
        .setProtectedHeader({ alg: "HS256", typ: RETRY_TYPE })
        .setSubject(retrySubject(token))
        .setExpirationTime(Math.floor(nowDate().getTime() / 1000) + RETRY_SECONDS)
        .sign(encoder.encode(guest.retrySecret!)),
    });
    if (uncertain && personalDetailsHold(body)) {
      // The check could not run: the original command, unchanged, may be asked about again. Its
      // token goes back only to its own sender.
      if (message(body)?.error === "personal-details-unavailable" && !holdsSensitiveText(bytes))
        return retry("personal-details-unavailable");
      return { ...unkept, code: "action-unknown" };
    }
    const result = canonical(body);
    const value = message(result?.value);
    if (value?.status === "committed") {
      const events = list(result?.events);
      const event = events.find(({ type }) => type === "visitor.referee");
      const played = events.find(({ type }) => type === "visitor.media");
      const ruling = message(message(event?.payload)?.outcome);
      if (ruling?.code)
        return { status: "refused", code: ruling.code, reason: plain(ruling.code, ruling.reason) };
      const reason = ruling && plain(ruling.code, ruling.reason);
      return {
        status: "committed",
        placeId: value.visitorSpaceId,
        ...(typeof value.brought === "string" && { thingId: value.brought }),
        ...(played && { eventId: played.eventId }),
        ...(ruling && { ruling: { ...ruling, reason }, text: reason }),
      } as Fields;
    }
    const declined = commandRefusal(body);
    if (declined) return declined;
    if (status >= 500 && !personalDetailsHold(body) && holdsSensitiveText(bytes))
      return { ...unkept, code: message(body)?.error ?? `http-${status}` };
    if (status >= 500 && !personalDetailsHold(body))
      return retry(message(body)?.error ?? `http-${status}`);
    return refused(status, body);
  }

  /** An answer that did nothing, as a refused outcome: the world's code and its plain reason. */
  function refused(status: number, body: unknown): Fields {
    const error = message(body);
    // Held for personal details: nothing was kept. The same text sent again with the confirmation
    // or correction ticket as `ticket` goes ahead (docs/protocols/personal-details.md).
    if (error?.error === "personal-details")
      return {
        status: "refused",
        code: "personal-details",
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

  /** A `visitor.*` command built as the client's `visitorRequest` builds it, answered as an outcome. */
  async function command(
    token: string,
    scope: Fields,
    kind: string,
    payload: Fields,
    listener?: string,
    ticket?: string,
    claim?: Claim,
  ) {
    const context = await observe("/v1/runtime/visitors/context", token, scope);
    const commandId = crypto.randomUUID();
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
        type: `visitor.${kind}`,
        target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
        expected:
          kind === "move" || kind === "referee"
            ? { partitionRevision: BigInt(String(context.partitionRevision)) }
            : {},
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
    if (claim === undefined) return submit(token, bytes, listener, ticket);
    const claimed = await claim.keep(bytes, listener);
    const outcome = await submit(token, claimed.bytes, claimed.listener, ticket);
    // Committed, its text was cleared: a lost holder's successor may now resubmit it unchanged.
    if (outcome.status === "committed" && claimed.bytes === bytes && withheldBytes(bytes))
      await claim.keep(bytes, listener, true);
    return outcome;
  }

  /**
   * Says `text` aloud to a resident and answers what they said and did. One `talkId` is one talk:
   * asked again with it, the world answers the same talk and neither line is said twice, so an
   * unanswered one is `pending` with its `talkId`.
   */
  async function talk(
    token: string,
    scope: Fields,
    resident: Fields,
    text: string,
    talkId: string = crypto.randomUUID(),
    ticket?: string,
  ) {
    const said = { version: 1, ...scope, actorId: resident.id, messageId: talkId, text };
    let status = 0;
    let body: unknown;
    let uncertain = false;
    for (let attempt = 0; attempt < COMMAND_ATTEMPTS; attempt++) {
      if (status >= 500 && !personalDetailsHold(body)) uncertain = true;
      ({ status, body } = await call("runtime", GUEST_TALK_ROUTE, token, said, ticket));
      if (status < 500) break;
    }
    const answer = message(body);
    if (status === 200 && answer?.said !== undefined) {
      const reply = message(answer.reply);
      return observed(
        token,
        scope,
        {
          status: "committed",
          talkId,
          reply: reply ? { speaker: resident, text: reply.text } : null,
          ...(answer.code !== undefined && { code: answer.code }),
          ...(answer.reason !== undefined && { reason: answer.reason }),
          ...(answer.act !== undefined && { act: answer.act }),
          ...(answer.disclosure !== undefined && { disclosure: answer.disclosure }),
        },
        // Words that were not said are not told back as said.
        answer.said === null ? undefined : "visitor.say",
        { text },
      );
    }
    if (uncertain || (status >= 500 && !personalDetailsHold(body)))
      return observed(token, scope, {
        status: "pending",
        code: "talk-unanswered",
        talkId,
        reason:
          "They have not answered yet. Send the same words again with this talkId for their answer.",
      });
    return observed(token, scope, commandRefusal(body) ?? refused(status, body));
  }

  /** The guest's shared-space scope: refused, with the world's reason, unless the world lets guests in. */
  async function authorizedScope(token: string) {
    return sharedScope((await required("games", GUEST_PATH, token)).scope);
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
    admission ??= (async () => {
      const refused = await guest.charge?.(token, bodyBytes);
      if (refused !== undefined) throw new SharedRefusal({ ok: false, ...refused });
    })();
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
  ) {
    if (outcome.status === "committed" && type === "visitor.whisper")
      outcome = { ...outcome, text: `You whispered to ${listener}: ${payload?.text}` };
    try {
      const look = await lookAt(token, scope);
      if (outcome.status !== "committed" && outcome.status !== "waited") return { outcome, look };
      const unread = await perceptions(token, scope);
      // A wait may already have read past this command, or another act may still be unread.
      // Render only the command the receipt confirms, from the server-built or MAC-verified payload.
      if (outcome.status === "committed") {
        if (type === "visitor.say") outcome = { ...outcome, text: `You said: ${payload?.text}` };
        if (type === "visitor.emote")
          outcome = { ...outcome, text: `You emoted: ${payload?.text}` };
        if (type === "visitor.move" || type === "visitor.join") {
          // Named as the reply names it: the place it shows, else an exit's destination.
          const exits: readonly { id: unknown; name?: unknown; to?: unknown }[] = look.exits;
          const place =
            outcome.placeId === look.place.id
              ? look.place.name
              : exits.find(({ to }) => to !== undefined && to === outcome.placeId)?.name;
          outcome = { ...outcome, text: place ? `You arrive in ${place}.` : "You arrive." };
        }
      }
      return { outcome, look, ...unread };
    } catch (error) {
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
    // The runtime's own speech rule, answered as its refusal rather than an owner failure.
    const outcome: Fields =
      (kind === "say" || kind === "whisper" || kind === "emote") && !validSpeechText(payload.text)
        ? {
            status: "refused",
            code: "invalid-speech",
            reason: "Speech is 1 to 512 well-formed characters, not only spaces.",
          }
        : await command(token, scope, kind, payload, listener, ticket, claim);
    await claim?.held();
    return observed(token, scope, outcome, `visitor.${kind}`, payload, listener);
  }

  /** A kept first answer: the tool's result, or the refusal it answered with. */
  async function replay(token: string, answer: string): Promise<Fields> {
    const { result = {}, refusal } = JSON.parse(answer) as { result?: Fields; refusal?: Fields };
    if (refusal !== undefined) throw new SharedRefusal(refusal);
    const eventIds = brought(result).flatMap((item) =>
      Array.isArray(item.eventIds) ? item.eventIds.map(String) : [],
    );
    if (eventIds.length === 0) return result;
    try {
      const scope = await authorizedScope(token);
      const { events } = await observe(GUEST_PERCEPTIONS_ROUTE, token, scope, { eventIds });
      const said = new Map(list(events).map(({ eventId, text }) => [eventId, text]));
      return broughtWords(result, (item) =>
        String(
          said.get(Array.isArray(item.eventIds) ? item.eventIds[0] : undefined) ?? WORDS_WITHHELD,
        ),
      );
    } catch (error) {
      if (error instanceof SharedRefusal) return result;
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
   * that lost it answers as the key now stands and reads nothing. Every answer but a pending one,
   * and every refusal of the request itself, is kept under the key; a pending answer or a failure
   * releases the claim. The store keeps a digest of `request`, never its text, and an answer
   * without a brought thing's words, which a repeat reads again.
   */
  async function keyed(
    token: string,
    key: string,
    request: string,
    run: (claim: Claim) => Promise<Fields>,
  ) {
    await charge(token);
    const step = (fields: Fields) =>
      required("games", GUEST_ACTIONS, token, { key, request, ...fields });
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
      const kept = JSON.stringify(
        result === undefined ? { refusal } : { result: broughtWords(result, () => WORDS_WITHHELD) },
      );
      const state = await step({ step: "answer", answer: kept });
      // This call's own answer is whole; only what is kept of it leaves the words out.
      if (result !== undefined && state.state === "answer" && state.answer === kept) return result;
      return settled(state);
    };
    // Nothing is read for this call unless it still holds its claim just before observing.
    const held = async () => {
      const row = await step({ step: "check", holder });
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
        const scope = await scopeOf(token);
        const outcome = await submit(token, claimed.bytes, listener);
        await held();
        result = await observed(
          token,
          scope,
          outcome,
          sent?.type,
          message(sent?.payload),
          listener,
        );
      } else
        result = await run({
          async keep(bytes, listener, cleared) {
            // Text not yet cleared is never kept: an empty marker stands in. Sensitive-looking
            // text is never kept, cleared or not.
            const withheld = cleared ? holdsSensitiveText(bytes) : withheldBytes(bytes);
            const row = await step({
              step: "bytes",
              holder,
              bytes: withheld ? "" : bytes,
              ...(listener !== undefined && { listener }),
            });
            if (row.state !== "run") throw new Superseded(row);
            return {
              bytes: typeof row.bytes === "string" && row.bytes !== "" ? row.bytes : bytes,
              listener: typeof row.listener === "string" ? row.listener : undefined,
            };
          },
          held,
        });
    } catch (error) {
      // Another call took the claim over (this one was lost) or answered: answer as it did.
      if (error instanceof Superseded) return settled(error.state);
      // A refusal of the request itself (an unknown id, invalid input) is its answer; access,
      // rate and outage refusals decided nothing, so the key is released.
      if (
        error instanceof SharedRefusal &&
        error.body !== KEY_REUSED &&
        (error.body.status === 400 || error.body.status === 422)
      )
        return keep({ refusal: error.body });
      await step({ step: "release", holder }).catch(() => undefined);
      throw error;
    }
    // A pending outcome is not yet answered: its repeat resubmits the kept bytes.
    if (message(result.outcome)?.status === "pending") {
      await step({ step: "release", holder }).catch(() => undefined);
      return result;
    }
    return keep({ result });
  }

  // One stateless exchange can keep checking the same stream. It shares only its admission
  // charge (`charge` is once per exchange), never the guest authorization or the world scope.
  return {
    retrySecret: guest.retrySecret,
    required,
    observe,
    perceptions,
    placeActions,
    lookAt,
    submit,
    command,
    authorizedScope,
    scopeOf,
    charge,
    observed,
    perform,
    talk,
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

/** A keyed action's identity: the tool and its arguments but the token, with sorted keys. */
function request(tool: string, args: Fields) {
  const { token: _token, ...rest } = args;
  return JSON.stringify(
    Object.fromEntries(Object.entries({ tool, ...rest }).sort(([a], [b]) => (a < b ? -1 : 1))),
  );
}

const retryable = new Set<string>();

/** The command types the defined `shared_*` tools build, and so the only ones `shared_retry` resubmits. */
export const retryableCommands: ReadonlySet<string> = retryable;

/** A committed play's result with what the player's app may open of it, or why it has only words. */
async function withOpened(shared: SharedPlay, token: string, result: Fields, presents: unknown) {
  const outcome = message(result.outcome);
  if (outcome?.status !== "committed" || outcome.eventId === undefined) return result;
  try {
    const { ok: _ok, ...media } = await shared.observe(
      "/v1/runtime/media/open",
      token,
      await shared.scopeOf(token),
      { event: outcome.eventId, ...(presents !== undefined && { presents }) },
    );
    return { ...result, media };
  } catch (error) {
    // The play stands, whatever became of the file; its words are in the feed or a repeat.
    const reason = error instanceof SharedRefusal ? error.body.reason : undefined;
    return { ...result, media: { reason: reason ?? NO_LINK } };
  }
}

/** Defines one `shared_*` tool: its refusals answered as the tool's error, its result as structured content. */
export function defineSharedTool<Args = Record<string, string>>(spec: {
  readonly name: string;
  readonly description: string;
  readonly properties: Record<string, JsonSchemaType>;
  readonly run: (shared: SharedPlay, args: Args, context: GuestToolContext) => Promise<Fields>;
  readonly optional?: readonly string[];
  readonly readOnly?: boolean;
  /** Each `visitor.*` command type the tool submits; a pending one of these `shared_retry` resends. */
  readonly commands?: readonly string[];
  /**
   * The tool may play a photo or recording: it takes an optional `presents`, and a committed play is
   * answered with the `media` the player's app may open. Asked anew on every repeat, never kept.
   */
  readonly opens?: boolean;
  /** Takes an optional `key` that makes repeating the same action answer as the first did. */
  readonly keyed?: boolean;
}): GuestTool {
  const { name, run, readOnly = false, commands = [], keyed = false, opens = false } = spec;
  const description = keyed ? `${spec.description}${KEYED}` : spec.description;
  const extra = { ...(opens && { presents }), ...(keyed && { key }) };
  const properties = { ...spec.properties, ...extra };
  const optional = [...(spec.optional ?? []), ...Object.keys(extra)];
  for (const type of commands) retryable.add(type);
  return defineGuestTool({
    names: [name],
    register: (context) =>
      context.server.registerTool(
        name,
        {
          description,
          inputSchema: fromJsonSchema({
            ...(object(properties) as object),
            required: Object.keys(properties).filter((key) => !optional.includes(key)),
          } as JsonSchemaType),
          annotations: { readOnlyHint: readOnly },
        },
        async (args) => {
          try {
            // The argument limit a signed-in visitor's command tools hold their input to.
            if (
              new TextEncoder().encode(JSON.stringify(args)).byteLength >
              WORLD_MCP_READ_MAX_ARGUMENT_BYTES
            )
              throw new SharedRefusal({ ok: false, status: 400, error: "invalid_tool_input" });
            // What the app presents decides no action, so a repeat may say it differently.
            const { key: chosen, presents, ...rest } = args as Record<string, unknown>;
            const answered =
              keyed && typeof chosen === "string"
                ? await context.shared.keyed(
                    String(rest.token),
                    chosen,
                    request(name, rest),
                    (claim) =>
                      run(
                        {
                          ...context.shared,
                          act: (token, kind, payload, ticket) =>
                            context.shared.act(token, kind, payload, ticket, claim),
                          perform: (token, scope, kind, payload, listener, ticket) =>
                            context.shared.perform(
                              token,
                              scope,
                              kind,
                              payload,
                              listener,
                              ticket,
                              claim,
                            ),
                        },
                        rest as Args,
                        context,
                      ),
                  )
                : await run(context.shared, rest as Args, context);
            const result = opens
              ? await withOpened(context.shared, String(rest.token), answered, presents)
              : answered;
            return {
              content: [{ type: "text" as const, text: JSON.stringify(result) }],
              structuredContent: result,
            };
          } catch (error) {
            if (!(error instanceof SharedRefusal)) throw error;
            const text = JSON.stringify(error.body);
            context.fail(text);
            return { content: [{ type: "text" as const, text }], isError: true };
          }
        },
      ),
  });
}
