import {
  type BrowserScope,
  ContractDecodeError,
  decodeBrowserScope,
  decodeClientForms,
  decodeMediaEntitlements,
  decodeNarrator,
  decodeRunWalk,
  literal,
  type MediaPresentation,
  nonNegativeInteger,
  record,
  string,
} from "@clockgrove/contracts/client";
import { choice, coded, type Decode, fieldsAt, list, yes } from "./decode.js";
import { decodePrivateGameLight, decodeTurnPerson, positiveInteger } from "./perceived.js";
import { type Traced, type TraceOptions, traced } from "./trace.js";
import { fact, factKind, normalizedAction, skill, sound, text } from "./turn-actions.js";
import {
  assisted,
  decodeRefereeRuling,
  decodeTurnAnswer,
  medium,
  player,
  REFEREE_REFUSAL_CODES,
  refusal,
  refusalCodes,
  refusalFields,
  score,
  scoreDetails,
  shownMedia,
  type TurnAnswer,
} from "./turn-answer.js";
import { type TurnMediaRequest, turnDecoder, turnRequest } from "./turn-media.js";
import { refusalFrom } from "./world-client.js";

const fields = fieldsAt("privateGame");

/** A character's answer as a talk's journal entry keeps it. */
function characterReply(value: unknown, path: string) {
  const source = literal(record(value, path).source, ["model", "fallback"] as const, path);
  // The act it took on what it believes of the visitor, and whom a fetch brought.
  const took = {
    act: choice("forgive", "refuse", "fetch", "guard", "warn", "question"),
    fetched: text,
  };
  return source === "model"
    ? fields({ text, source: choice(source) }, took)(value, path)
    : fields({ text, source: choice(source), why: choice("off", "budget", "failed") }, took)(
        value,
        path,
      );
}

/** A journaled action: a talk also carries the answer it got, which no client submits. */
function journaledAction(value: unknown, path: string) {
  return record(value, path).kind === "talk"
    ? fields({ kind: choice("talk"), characterId: string }, { topic: text, reply: characterReply })(
        value,
        path,
      )
    : normalizedAction(value, path);
}

function observation(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, ["status", "inventory", "examine"] as const, path);
  return kind === "examine"
    ? fields(
        { kind: choice(kind) },
        { objectId: string, sense: choice("look", "touch", "smell", "listen") },
      )(value, path)
    : fields({ kind: choice(kind), characterId: string })(value, path);
}

/** A test of skill's try: the player's app claims how it went; the game decides what it causes. */
function skillTry(value: unknown, path: string) {
  return fields({
    kind: choice("try"),
    result: skill.result,
    action: normalizedAction,
  })(value, path);
}

export type PrivateGameAction =
  | ReturnType<typeof observation>
  | ReturnType<typeof normalizedAction>
  | ReturnType<typeof skillTry>;

export function decodePrivateGameAction(value: unknown, path = "action"): PrivateGameAction {
  const { kind } = record(value, path);
  if (kind === "status" || kind === "inventory" || kind === "examine")
    return observation(value, path);
  if (kind === "try") return skillTry(value, path);
  return normalizedAction(value, path);
}

export const PRIVATE_GAME_REFEREE_REFUSAL_CODES = REFEREE_REFUSAL_CODES;
export type PrivateGameRefereeRefusalCode = (typeof PRIVATE_GAME_REFEREE_REFUSAL_CODES)[number];

export const privateGameRefusalCodes: readonly PrivateGameRefusalCode[] = refusalCodes;
export type PrivateGameRefusalCode = (typeof refusalCodes)[number];
export type PrivateGameRefusal = ReturnType<typeof refusal>;

const hintLevel = choice("nudge", "pointer", "answer");
function flag(value: unknown, path: string) {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}

export const decodePrivateGameAssists = fields({ assists: flag });
export type PrivateGameAssists = ReturnType<typeof decodePrivateGameAssists>;

const assistsOff = fields({ refusal: fields({ code: choice("hints-off"), reason: string }) });
const wayBack = fields({
  ...assisted,
  path: nullable(list(fields({ exit: string, place: string }))),
});
export function decodePrivateGameWayBack(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? assistsOff(value, path) : wayBack(value, path);
}
export type PrivateGameWayBack = ReturnType<typeof decodePrivateGameWayBack>;

const availableActions = fields({ ...assisted, actions: list(normalizedAction) });
export function decodePrivateGameActions(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? assistsOff(value, path) : availableActions(value, path);
}
export type PrivateGameActions = ReturnType<typeof decodePrivateGameActions>;

const hintRefusal = fields({ refusal }, assisted);
const hintAnswer = fields({
  ...assisted,
  hint: fields({ level: hintLevel, cost: nonNegativeInteger, text: string }),
});
export function decodePrivateGameHint(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? hintRefusal(value, path) : hintAnswer(value, path);
}
export type PrivateGameHint = ReturnType<typeof decodePrivateGameHint>;

export type PrivateGameNameReading = { proper?: true; article?: string };

export function decodePrivateGamePerception(value: unknown, path = "perception") {
  const kinds = [
    "speech",
    "arrived",
    "left",
    "act",
    "heard",
    "won",
    "light",
    "fire",
    "recalled",
    "media",
  ] as const;
  const kind = literal(record(value, path).kind, kinds, path);
  switch (kind) {
    case "heard":
    case "won":
    // Another visitor called back at the entry a thing this visitor held.
    case "recalled":
      return fields({ kind: choice(kind), text: string })(value, path);
    // `private` marks a whisper meant for this visitor alone.
    case "speech":
      return fields(
        { kind: choice(kind), speaker: decodeTurnPerson, text: string },
        { private: yes },
      )(value, path);
    // A fire's light, smoke or sound reached the visitor.
    case "fire":
      return fields({
        kind: choice(kind),
        sense: choice("sight", "smell", "hearing"),
        text: string,
      })(value, path);
    // The light in the visitor's place changed.
    case "light":
      return fields({ kind: choice(kind), light: decodePrivateGameLight, text: string })(
        value,
        path,
      );
    case "arrived":
    case "left":
      return fields({ kind: choice(kind), person: decodeTurnPerson })(value, path);
    case "act":
      return fields({ kind: choice(kind), person: decodeTurnPerson, text: string })(value, path);
    // Someone here showed a photograph or film, or played a recording.
    case "media":
      return fields(
        { kind: choice(kind), person: decodeTurnPerson, text: string, medium },
        shownMedia,
      )(value, path);
  }
}
export type PrivateGamePerception = ReturnType<typeof decodePrivateGamePerception>;

export const decodePrivateGamePerceptions = fields(
  {
    perceptions: list(
      fields({
        position: positiveInteger,
        cause: nonNegativeInteger,
        perception: decodePrivateGamePerception,
      }),
    ),
  },
  assisted,
);
export type PrivateGamePerceptions = ReturnType<typeof decodePrivateGamePerceptions>;

export interface PrivateGamePerceptionsOptions {
  readonly after?: number;
  readonly waitMs?: number;
}

export const decodePrivateGameStart = fields(
  {
    answer: decodeTurnAnswer,
    identity: fields({ issuer: string, subject: string }),
  },
  {
    ...assisted,
    token: string,
    opening: string,
    goal: string,
    howTo: string,
    suggestions: list(observation),
  },
);
export type PrivateGameStart = ReturnType<typeof decodePrivateGameStart>;

/** A pass to the world's shared space: `token` plays the same visitor there, in `scope`. */
const sharedCarryOn = fields({
  token: string,
  scope: decodeBrowserScope,
  narrator: nullable(decodeNarrator),
});
/** What a pass answers: a game's has `answer`, the shared space's has `scope`; both a new `token`. */
export function decodePrivateGameCarryOn(value: unknown, path = "privateGame") {
  if ("scope" in record(value, path)) return sharedCarryOn(value, path);
  const start = decodePrivateGameStart(value, path);
  return { ...start, token: string(start.token, `${path}.token`) };
}
export type PrivateGameCarryOn = ReturnType<typeof decodePrivateGameCarryOn>;

function costQuantity(value: unknown, path: string) {
  if (typeof value !== "string") return nonNegativeInteger(value, path);
  if (!/^[1-9]\d*$/u.test(value) || Number.isSafeInteger(Number(value)))
    throw new ContractDecodeError(path, "expected decimal integer above the safe range");
  return value;
}

export const decodePrivateGameSummary = fields({
  gameId: string,
  startedAtMs: nonNegativeInteger,
  lastActiveAtMs: nonNegativeInteger,
  turn: nonNegativeInteger,
  status: choice("playing", "won", "ended"),
  playerPseudonym: string,
  cost: fields({ knownCostMicrousd: costQuantity, unknownCalls: costQuantity }),
});
export type PrivateGameSummary = ReturnType<typeof decodePrivateGameSummary>;

export const decodePrivateGameList = fields({
  games: list(decodePrivateGameSummary),
  nextCursor: (v: unknown, p: string) => (v === null ? null : string(v, p)),
});
export type PrivateGameList = ReturnType<typeof decodePrivateGameList>;

export interface PrivateGameListOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

function nullable<T>(decode: Decode<T>): Decode<T | null> {
  return (v, p) => (v === null ? null : decode(v, p));
}

function amount(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new ContractDecodeError(path, "expected a non-negative finite number");
  return value;
}

function words(value: unknown, path: string) {
  return value === "" ? value : string(value, path);
}

export const decodePrivateGameCallNote = fields({
  tool: string,
  app: string,
  version: string,
  words,
});
export type PrivateGameCallNote = ReturnType<typeof decodePrivateGameCallNote>;

const modelMetrics = {
  feature: string,
  requestedModel: string,
  servedModel: string,
  inputTokens: nonNegativeInteger,
  outputTokens: nonNegativeInteger,
  costUsd: nullable(amount),
  latencyMs: amount,
  firstTextMs: nullable(amount),
};
export const decodePrivateGameModelCall = fields({ ...modelMetrics, callId: string });
export type PrivateGameModelCallRecord = ReturnType<typeof decodePrivateGameModelCall>;

const modelCalls = list(
  fields({
    ...modelMetrics,
    input: fields({ privacyClass: choice("conversation", "private_cognition"), text: string }),
  }),
);
export const decodePrivateGameCallCompletion = fields(
  { answerBytes: nonNegativeInteger, elapsedMs: amount },
  { modelCalls },
);
export type PrivateGameCallCompletion = ReturnType<typeof decodePrivateGameCallCompletion>;

export const decodePrivateGameCallReceipt = fields({ sequence: positiveInteger });
export type PrivateGameCallReceipt = ReturnType<typeof decodePrivateGameCallReceipt>;

export const decodePrivateGameCall = fields({
  sequence: positiveInteger,
  tool: string,
  app: nullable(string),
  version: nullable(string),
  words: nullable(words),
  wordLength: nullable(nonNegativeInteger),
  outcome: string,
  commandId: nullable(string),
  journalPosition: nullable(positiveInteger),
  points: list(string),
  rule: nullable(string),
  traceId: string,
  answerBytes: nullable(nonNegativeInteger),
  elapsedMs: nullable(amount),
  modelCalls: list(decodePrivateGameModelCall),
});
export type PrivateGameCall = ReturnType<typeof decodePrivateGameCall>;

export const decodePrivateGameCalls = fields({ calls: list(decodePrivateGameCall) });
export type PrivateGameCalls = ReturnType<typeof decodePrivateGameCalls>;
export const decodePrivateGameCallsOptions = fields(
  {},
  { after: nonNegativeInteger, limit: nonNegativeInteger },
);
export type PrivateGameCallsOptions = ReturnType<typeof decodePrivateGameCallsOptions>;

export interface PrivateGamePlayerOptions extends TraceOptions {
  readonly call?: PrivateGameCallNote;
}

/**
 * `name` is how other visitors see you; one matching a place, thing or person is refused. A game
 * whose bodies can be harmed needs `agree: ["harm"]`, else it refuses `harm-not-agreed`.
 */
export interface PrivateGameStartOptions extends PrivateGamePlayerOptions {
  readonly name?: string;
  readonly agree?: readonly "harm"[];
}

function coming(options: PrivateGameStartOptions | undefined) {
  const { name, agree } = options ?? {};
  return {
    ...(name !== undefined && { name: string(name, "name") }),
    ...(agree !== undefined && { agree: list(choice("harm"))(agree, "agree") }),
  };
}

/** One change in a thing's history: `cause` is the act's position in the reader's own journal. */
const thingChange = fields(
  {
    thing: string,
    cause: positiveInteger,
    act: string,
    how: choice("blow", "fall", "load", "wear", "mend", "restore", "fire", "collapse"),
    to: string,
  },
  {
    // Missing only for a fire no visitor set, and what it brought down.
    by: string,
    from: string,
    pieces: list(string),
    spilled: list(string),
    used: string,
    // In a collapse: the change before this one; for a fallen part, where it came to rest.
    after: string,
    on: string,
    place: string,
  },
);
/** What the reader may know of a thing's changes, and the condition it shows them now. */
export const decodePrivateGameThingHistory = fields(
  { changes: list(thingChange) },
  { ...assisted, shows: string },
);
export type PrivateGameThingHistory = ReturnType<typeof decodePrivateGameThingHistory>;

/** One step behind a thing, as the reader perceived it; `missed` tells nothing of the step. */
function whyStep(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, ["missed", "change", "now"], path);
  switch (kind) {
    case "missed":
      return fields({ kind: choice(kind) })(value, path);
    case "change":
      return fields({
        kind: choice(kind),
        before: string,
        act: string,
        outcome: string,
        thing: string,
        things: list(string),
        people: list(string),
      })(value, path);
    case "now":
      return fields({ kind: choice(kind), text: string, thing: string })(value, path);
  }
}
/** The recorded causes behind a thing, oldest first; draw it with `whyPanels`. */
export const decodePrivateGameWhyChain = fields(
  { gameId: string, guestId: string, thing: string, steps: list(whyStep) },
  assisted,
);
export type PrivateGameWhyChain = ReturnType<typeof decodePrivateGameWhyChain>;

export const decodePrivateGameInvitation = fields({ invitation: string, expiresAt: string });
export type PrivateGameInvitation = ReturnType<typeof decodePrivateGameInvitation>;
export const decodePrivateGameWithdrawal = fields({ withdrawn: yes });
export type PrivateGameWithdrawal = ReturnType<typeof decodePrivateGameWithdrawal>;
export const decodePrivateGamePass = fields({ pass: string, expiresAt: string });
export type PrivateGamePass = ReturnType<typeof decodePrivateGamePass>;
export const decodePrivateGameLeave = fields({ left: yes });
export type PrivateGameLeave = ReturnType<typeof decodePrivateGameLeave>;
export const decodePrivateGameRemoval = fields({ removed: yes });
export type PrivateGameRemoval = ReturnType<typeof decodePrivateGameRemoval>;

type PlayerResult<T> = Traced<T & { readonly callSequence?: number }>;

function callHeader(note: PrivateGameCallNote) {
  const bytes = new TextEncoder().encode(JSON.stringify(decodePrivateGameCallNote(note)));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export const decodePrivateGameScore = fields(score, scoreDetails);
export type PrivateGameScore = ReturnType<typeof decodePrivateGameScore>;
const explanation = coded(fields(refusalFields, { rule: string }), ...refusalCodes);
export const decodePrivateGameWhy = fields(
  {
    refusal: (value: unknown, path: string) => (value === null ? null : explanation(value, path)),
  },
  assisted,
);
export type PrivateGameWhy = ReturnType<typeof decodePrivateGameWhy>;

const point = { cause: nonNegativeInteger };
const award = { id: string };
function scorePoint(value: unknown, path: string) {
  if ("cost" in record(value, path))
    return fields({
      cause: positiveInteger,
      cost: nonNegativeInteger,
      event: fields({ kind: choice("hint") }),
    })(value, path);
  if ("id" in record(value, path)) return fields({ ...point, ...award, event: fact })(value, path);
  return fields({ ...point, event: fields({ kind: factKind }) })(value, path);
}
export const decodePrivateGameWhyScore = fields(
  {
    points: list(scorePoint),
  },
  assisted,
);
export type PrivateGameWhyScore = ReturnType<typeof decodePrivateGameWhyScore>;

const visit = { place: string };
/** In a game that allows harm: what the visitor agreed to on coming in. */
const agreed = list(choice("harm"));
/** In a game someone joined: the guest whose request it was. */
const by = { by: string };
function entry(value: unknown, path: string) {
  const kind = literal(
    record(value, path).kind,
    [
      "started",
      "joined",
      "won",
      "action",
      "hearing",
      "perception",
      "point",
      "undo",
      "start-over",
      "hint-request",
      "hint",
      "left",
      "recalled",
      "warned",
      "withdrawn",
    ],
    path,
  );
  switch (kind) {
    case "started":
      return fields({ kind: choice(kind), ...player }, { ...visit, name: string, agreed })(
        value,
        path,
      );
    case "joined":
      return fields({ kind: choice(kind), guestId: string }, { ...visit, name: string, agreed })(
        value,
        path,
      );
    case "won":
      return fields(
        { kind: choice(kind), cause: nonNegativeInteger, text: string },
        { for: string },
      )(value, path);
    case "recalled":
      return fields({ kind: choice(kind), cause: nonNegativeInteger, text: string })(value, path);
    // A brought photo or recording was deleted, by whoever brought it, the world's owner or the
    // world that kept its file.
    case "withdrawn":
      return fields(
        { kind: choice(kind), objectId: string, by: choice("bringer", "owner", "world") },
        visit,
      )(value, path);
    // A visitor left, or the leading visitor `by` removed them.
    case "left":
      return fields({ kind: choice(kind), guestId: string }, { ...visit, ...by })(value, path);
    case "action": {
      const result = fields(
        { kind: choice(kind), action: journaledAction },
        { ...visit, ruling: decodeRefereeRuling, skill: fields(skill), ...by },
      )(value, path);
      if (result.ruling && result.action.kind !== "referee")
        throw new ContractDecodeError(
          `${path}.ruling`,
          "expected a ruling only on a referee action",
        );
      return result;
    }
    // The visitor was warned this act would bring parts down; repeated next, it goes ahead.
    case "warned":
      return fields({ kind: choice(kind), action: journaledAction }, visit)(value, path);
    case "hearing":
      return fields({ kind: choice(kind), cause: nonNegativeInteger, text: string, change: sound })(
        value,
        path,
      );
    case "perception":
      return fields({
        kind: choice(kind),
        cause: nonNegativeInteger,
        perception: decodePrivateGamePerception,
      })(value, path);
    case "hint-request":
      return fields({ kind: choice(kind) }, by)(value, path);
    case "hint":
      return fields({
        kind: choice(kind),
        cause: positiveInteger,
        level: hintLevel,
        cost: nonNegativeInteger,
        text: string,
      })(value, path);
    case "point":
      return fields({ kind: choice(kind), ...point }, { ...award, ...by })(value, path);
    case "undo":
      return fields(
        {
          kind: choice(kind),
          action: (v: unknown, p: string) => (v === null ? null : nonNegativeInteger(v, p)),
        },
        visit,
      )(value, path);
    case "start-over":
      return fields({ kind: choice(kind) }, visit)(value, path);
  }
}
export const decodePrivateGameJournal = fields(
  {
    journal: list(entry),
    refusals: list(explanation),
  },
  assisted,
);
/** The recorded character choices behind the action at a cause position. */
export const decodePrivateGameDecisions = fields({ explanations: list(string) }, assisted);
export type PrivateGameDecisions = ReturnType<typeof decodePrivateGameDecisions>;
export const decodePrivateGameEventWhy = fields({ event: entry }, { ...assisted, cause: entry });
export type PrivateGameEventWhy = ReturnType<typeof decodePrivateGameEventWhy>;
export type PrivateGameJournal = ReturnType<typeof decodePrivateGameJournal>;

const inspectPath = "/v1/runtime/runs/inspect";
/** A private inspection selects exactly one call in the game. */
export function decodePrivateGamePrompt(value: unknown, path = "privateGame") {
  const { entry, runs } = decodeRunWalk(value);
  const [run] = runs;
  if (
    !("runId" in entry) ||
    runs.length !== 1 ||
    !run?.prompt ||
    run.activation !== "private_game_call" ||
    run.runId !== entry.runId ||
    entry.runId !== `private:${run.sessionId}:${run.prompt.artifactId}` ||
    run.wordLength === undefined ||
    run.withheldReason === undefined
  )
    throw new ContractDecodeError(path, "expected one run for the selected call");
  if ((run.prompt.text === null) !== (run.withheldReason !== null))
    throw new ContractDecodeError(path, "expected a reason only for withheld content");
  return { entry, runs: [run] } as const;
}
export type PrivateGamePrompt = ReturnType<typeof decodePrivateGamePrompt>;

function gamePath(gameId: string) {
  if (gameId === "." || gameId === "..")
    throw new ContractDecodeError("gameId", "invalid path segment");
  return `/${encodeURIComponent(string(gameId, "gameId"))}`;
}

export class PrivateGameClient {
  constructor(
    readonly origin: string,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  private request<T extends object>(
    options: PrivateGamePlayerOptions | undefined,
    path: string,
    token: string | undefined,
    decode: Decode<T>,
    method = "GET",
    body?: object,
    signal?: AbortSignal,
  ): Traced<T> {
    return traced(
      options,
      async (send) => {
        const route = path === inspectPath ? path : `/v1/private-games${path}`;
        const response = await send(new URL(route, this.origin), {
          method,
          ...(signal && { signal }),
          headers: {
            ...(token !== undefined ? { authorization: `Bearer ${string(token, "token")}` } : {}),
            ...(options?.call !== undefined ? { "Clockgrove-Call": callHeader(options.call) } : {}),
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const sequence = response.headers.get("Clockgrove-Call-Sequence");
        if (!response.ok) {
          const refusal = await refusalFrom(response);
          const value = Number(sequence);
          if (Number.isSafeInteger(value) && value > 0)
            Object.defineProperty(refusal, "callSequence", { value });
          throw refusal;
        }
        const result = decode(await response.json(), "privateGame");
        if (sequence !== null)
          Object.defineProperty(result, "callSequence", {
            value: positiveInteger(Number(sequence), "Clockgrove-Call-Sequence"),
          });
        return result;
      },
      this.fetch,
    );
  }

  /** Read the current answer with its files, discover forms or collect a pending play. */
  readTurnMedia(
    gameId: string,
    token: string,
    request: TurnMediaRequest,
    options?: PrivateGamePlayerOptions & { readonly signal?: AbortSignal },
  ) {
    return this.request(
      options,
      `${gamePath(gameId)}/media/turn`,
      token,
      turnDecoder(request),
      "POST",
      turnRequest(request),
      options?.signal,
    );
  }

  /** The media this player and app may present. */
  readSettings(
    gameId: string,
    token: string,
    presentation: MediaPresentation = {},
    options?: PrivateGamePlayerOptions,
  ) {
    return this.request(
      options,
      `${gamePath(gameId)}/media/settings`,
      token,
      fields({ media: decodeMediaEntitlements }, { forms: decodeClientForms }),
      "POST",
      { version: 1, ...presentation },
    );
  }

  /** Read one model request under the linked owner's content ceiling. */
  inspectPrompt(
    scope: BrowserScope,
    gameId: string,
    callId: string,
    credential: string,
    options?: TraceOptions,
  ): Traced<PrivateGamePrompt> {
    const runId = `private:${string(gameId, "gameId")}:${string(callId, "callId")}`;
    return this.request(
      options,
      inspectPath,
      credential,
      (value, path) => {
        const result = decodePrivateGamePrompt(value, path);
        if (result.entry.runId !== runId)
          throw new ContractDecodeError(path, "unexpected private call");
        return result;
      },
      "POST",
      { version: 1, ...decodeBrowserScope(scope), runId },
    );
  }

  list(
    token: string,
    { cursor, limit }: PrivateGameListOptions = {},
    options?: TraceOptions,
  ): Traced<PrivateGameList> {
    const params = new URLSearchParams();
    if (cursor !== undefined) params.set("cursor", string(cursor, "cursor"));
    if (limit !== undefined) params.set("limit", String(nonNegativeInteger(limit, "limit")));
    return this.request(options, params.size ? `?${params}` : "", token, decodePrivateGameList);
  }
  recordCall(
    gameId: string,
    token: string,
    note: PrivateGameCallNote,
    options?: TraceOptions,
  ): Traced<PrivateGameCallReceipt> {
    return this.request(
      { ...options, call: note },
      `${gamePath(gameId)}/calls`,
      token,
      decodePrivateGameCallReceipt,
      "POST",
      {},
    );
  }

  completeCall(
    gameId: string,
    token: string,
    sequence: number,
    completion: PrivateGameCallCompletion,
    options?: TraceOptions,
  ): Traced<PrivateGameCallReceipt> {
    return this.request(
      options,
      `${gamePath(gameId)}/calls/${positiveInteger(sequence, "sequence")}/complete`,
      token,
      decodePrivateGameCallReceipt,
      "POST",
      decodePrivateGameCallCompletion(completion),
    );
  }

  calls(
    gameId: string,
    token: string,
    page: PrivateGameCallsOptions = {},
    options?: TraceOptions,
  ): Traced<PrivateGameCalls> {
    const { after, limit } = decodePrivateGameCallsOptions(page);
    const params = new URLSearchParams();
    if (after !== undefined) params.set("after", String(after));
    if (limit !== undefined) params.set("limit", String(limit));
    return this.request(
      options,
      `${gamePath(gameId)}/calls${params.size ? `?${params}` : ""}`,
      token,
      decodePrivateGameCalls,
    );
  }

  start(token?: string, options?: PrivateGameStartOptions): PlayerResult<PrivateGameStart> {
    const body = coming(options);
    return this.request(
      options,
      "",
      token,
      decodePrivateGameStart,
      "POST",
      Object.keys(body).length ? body : undefined,
    );
  }
  /** Join through an invitation; without `token` the answer carries a new guest token. */
  join(
    invitation: string,
    token?: string,
    options?: PrivateGameStartOptions,
  ): PlayerResult<PrivateGameStart> {
    return this.request(options, "/join", token, decodePrivateGameStart, "POST", {
      invitation: string(invitation, "invitation"),
      ...coming(options),
    });
  }
  /**
   * Only the visitor who leads the game may invite: its starter, and once the starter leaves,
   * whoever joined first among those still in it. Each invitation admits one visitor until
   * `expiresAt`.
   */
  invite(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameInvitation> {
    return this.request(
      options,
      `${gamePath(gameId)}/invitations`,
      token,
      decodePrivateGameInvitation,
      "POST",
      {},
    );
  }
  withdrawInvitation(
    gameId: string,
    token: string,
    invitation: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWithdrawal> {
    return this.request(
      options,
      `${gamePath(gameId)}/invitations/withdraw`,
      token,
      decodePrivateGameWithdrawal,
      "POST",
      { invitation: string(invitation, "invitation") },
    );
  }
  /**
   * Ask for a pass: a few words that let the guest `token` names go on from another app, once,
   * until `expiresAt`, in this game or, with `gameId` undefined, in the world's shared space. Show
   * them to that player alone; a new pass replaces the last.
   */
  pass(
    gameId: string | undefined,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGamePass> {
    return this.request(options, "/passes", token, decodePrivateGamePass, "POST", {
      ...(gameId !== undefined && { gameId: string(gameId, "gameId") }),
    });
  }
  /**
   * Go on where a pass leads, a game or the shared space, as the visitor who asked for it, with a
   * new guest token. Theirs from the other app keeps working unless `endOld`.
   */
  carryOn(
    pass: string,
    { endOld, ...options }: PrivateGamePlayerOptions & { readonly endOld?: boolean } = {},
  ): PlayerResult<PrivateGameCarryOn> {
    return this.request(options, "/carry-on", undefined, decodePrivateGameCarryOn, "POST", {
      pass: string(pass, "pass"),
      ...(endOld !== undefined && { endOld }),
    });
  }
  /**
   * Leave a game others joined: what the visitor held lies where they stood, the game goes on and
   * `token` reaches it no more. The only visitor present is refused `last-visitor`.
   */
  leave(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameLeave> {
    return this.request(
      options,
      `${gamePath(gameId)}/leave`,
      token,
      decodePrivateGameLeave,
      "POST",
      {},
    );
  }
  /**
   * The leading visitor removes another, named by their `personId` in look's people; it works as
   * their leaving.
   */
  remove(
    gameId: string,
    token: string,
    personId: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameRemoval> {
    return this.request(
      options,
      `${gamePath(gameId)}/remove`,
      token,
      decodePrivateGameRemoval,
      "POST",
      { personId: string(personId, "personId") },
    );
  }
  /**
   * Copy a recorded game through journal `position` (1 selects `started`) with the world
   * owner's bearer token. The answer is a guest start: play the copy with its token. A game whose
   * bodies can be harmed needs the copier's own `agree: ["harm"]`.
   */
  copy(
    gameId: string,
    ownerToken: string,
    position: number,
    options?: PrivateGamePlayerOptions & Pick<PrivateGameStartOptions, "agree">,
  ): PlayerResult<PrivateGameStart> {
    const { agree } = coming(options);
    return this.request(
      options,
      `${gamePath(gameId)}/copy`,
      ownerToken,
      decodePrivateGameStart,
      "POST",
      { position: positiveInteger(position, "position"), ...(agree && { agree }) },
    );
  }
  act(
    gameId: string,
    token: string,
    action: PrivateGameAction,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<TurnAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/act`,
      token,
      decodeTurnAnswer,
      "POST",
      decodePrivateGameAction(action),
    );
  }
  current(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<TurnAnswer> {
    return this.request(options, gamePath(gameId), token, decodeTurnAnswer);
  }
  /**
   * The changes to the thing `thing` (a pack id) and to what it came from, or with none every
   * change, as far as the caller may know them, and what the thing shows them now.
   */
  thingHistory(
    gameId: string,
    token: string,
    thing?: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameThingHistory> {
    const params = new URLSearchParams();
    if (thing !== undefined) params.set("thing", text(thing, "thing"));
    return this.request(
      options,
      `${gamePath(gameId)}/history${params.size ? `?${params}` : ""}`,
      token,
      decodePrivateGameThingHistory,
    );
  }
  why(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhy> {
    return this.request(options, `${gamePath(gameId)}/why`, token, decodePrivateGameWhy);
  }
  /** Perception entries after journal position `after`, waiting up to `waitMs` for the next one. */
  perceptions(
    gameId: string,
    token: string,
    { after, waitMs }: PrivateGamePerceptionsOptions = {},
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGamePerceptions> {
    const params = new URLSearchParams();
    if (after !== undefined) params.set("after", String(nonNegativeInteger(after, "after")));
    if (waitMs !== undefined) {
      if (nonNegativeInteger(waitMs, "waitMs") > 30_000)
        throw new ContractDecodeError("waitMs", "expected at most 30000");
      params.set("waitMs", String(waitMs));
    }
    return this.request(
      options,
      `${gamePath(gameId)}/perceptions${params.size ? `?${params}` : ""}`,
      token,
      decodePrivateGamePerceptions,
    );
  }
  whyEvent(
    gameId: string,
    token: string,
    position: number,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameEventWhy> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?event=${nonNegativeInteger(position, "position")}`,
      token,
      decodePrivateGameEventWhy,
    );
  }
  /**
   * The causes behind `thing`, an id the caller's answer shows or the pack id of a thing they saw
   * change. A step they did not perceive is `missed`, whoever told them of it.
   */
  whyChain(
    gameId: string,
    token: string,
    thing: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhyChain> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?${new URLSearchParams({ chain: text(thing, "thing") })}`,
      token,
      decodePrivateGameWhyChain,
    );
  }
  /** Why the characters acted as they did for the action at `cause`, a perception's cause. */
  whyDecisions(
    gameId: string,
    token: string,
    cause: number,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameDecisions> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?decisions=${nonNegativeInteger(cause, "cause")}`,
      token,
      decodePrivateGameDecisions,
    );
  }
  whyRefusal(
    gameId: string,
    token: string,
    position: number,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhy> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?refusal=${nonNegativeInteger(position, "position")}`,
      token,
      decodePrivateGameWhy,
    );
  }
  score(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameScore> {
    return this.request(options, `${gamePath(gameId)}/score`, token, decodePrivateGameScore);
  }
  whyScore(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhyScore> {
    return this.request(options, `${gamePath(gameId)}/why-score`, token, decodePrivateGameWhyScore);
  }
  setAssists(
    gameId: string,
    token: string,
    enabled: boolean,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAssists> {
    return this.request(
      options,
      `${gamePath(gameId)}/assists`,
      token,
      decodePrivateGameAssists,
      "POST",
      { enabled: flag(enabled, "enabled") },
    );
  }
  wayBack(
    gameId: string,
    token: string,
    place: string,
    options?: PrivateGamePlayerOptions & { readonly occurrence?: number },
  ): PlayerResult<PrivateGameWayBack> {
    const params = new URLSearchParams({ place: string(place, "place") });
    if (options?.occurrence !== undefined)
      params.set("occurrence", String(positiveInteger(options.occurrence, "occurrence")));
    return this.request(
      options,
      `${gamePath(gameId)}/way-back?${params}`,
      token,
      decodePrivateGameWayBack,
    );
  }
  availableActions(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameActions> {
    return this.request(options, `${gamePath(gameId)}/actions`, token, decodePrivateGameActions);
  }
  hint(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameHint> {
    return this.request(
      options,
      `${gamePath(gameId)}/hint`,
      token,
      decodePrivateGameHint,
      "POST",
      {},
    );
  }
  journal(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameJournal> {
    return this.request(options, `${gamePath(gameId)}/journal`, token, decodePrivateGameJournal);
  }
  undo(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<TurnAnswer> {
    return this.request(options, `${gamePath(gameId)}/undo`, token, decodeTurnAnswer, "POST");
  }
  startOver(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<TurnAnswer> {
    return this.request(options, `${gamePath(gameId)}/start-over`, token, decodeTurnAnswer, "POST");
  }
  restart(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<TurnAnswer> {
    return this.request(options, `${gamePath(gameId)}/restart`, token, decodeTurnAnswer, "POST");
  }
}
