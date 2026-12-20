import {
  array,
  type BrowserScope,
  ContractDecodeError,
  decodeBrowserScope,
  decodeRunWalk,
  exactKeys,
  integer,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "@clockgrove/contracts/client";
import { type Traced, type TraceOptions, traced } from "./trace.js";
import { refusalFrom } from "./world-client.js";

type Decode<T> = (value: unknown, path: string) => T;
type Fields = Record<string, Decode<unknown>>;
type Decoded<F extends Fields> = { readonly [K in keyof F]: ReturnType<F[K]> };

function fields<R extends Fields, O extends Fields = Record<never, never>>(
  required: R,
  optional?: O,
) {
  return (input: unknown, path = "privateGame"): Decoded<R> & Partial<Decoded<O>> => {
    const value = record(input, path);
    exactKeys(value, Object.keys(required), Object.keys(optional ?? {}), path);
    const result: Record<string, unknown> = {};
    for (const [key, decode] of Object.entries(required))
      result[key] = decode(value[key], `${path}.${key}`);
    if (optional)
      for (const [key, decode] of Object.entries(optional)) {
        if (key in value) result[key] = decode(value[key], `${path}.${key}`);
      }
    return result as Decoded<R> & Partial<Decoded<O>>;
  };
}

function choice<T extends string>(...choices: T[]): Decode<T> {
  return (v, p) => literal(v, choices, p);
}
function list<T>(decode: Decode<T>): Decode<readonly T[]> {
  return (v, p) => array(v, p, decode);
}

const use = choice("strike", "pry", "open", "consume");
const sense = choice("listen", "touch", "light", "extinguish");
const sound = choice("sound-stopped", "sound-returned");
const actions = [
  "move",
  "pickup",
  "drop",
  "put",
  "use",
  "light",
  "extinguish",
  "listen",
  "touch",
] as const;

function normalizedAction(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, actions, path);
  switch (kind) {
    case "move":
      return fields({ kind: choice(kind), exit: string })(value, path);
    case "pickup":
    case "drop":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    case "put":
      return fields({ kind: choice(kind), objectId: string, containerId: string })(value, path);
    case "use":
      return fields({ kind: choice(kind), targetId: string, toolId: string, use })(value, path);
    case "light":
    case "extinguish":
      return fields({ kind: choice(kind), target: string })(value, path);
    case "listen":
    case "touch":
      return fields({ kind: choice(kind) })(value, path);
  }
}

export type PrivateGameAction =
  | ReturnType<typeof normalizedAction>
  | { readonly kind: "take"; readonly objectId: string }
  | { readonly kind: "put-out"; readonly target: string };

export function decodePrivateGameAction(value: unknown, path = "action"): PrivateGameAction {
  const { kind } = record(value, path);
  if (kind === "take") return fields({ kind: choice(kind), objectId: string })(value, path);
  if (kind === "put-out") return fields({ kind: choice(kind), target: string })(value, path);
  return normalizedAction(value, path);
}

const travelCodes = ["not-joined", "unknown-space", "no-exit", "too-dark", "entry-denied"] as const;
const refusal = {
  code: choice(
    ...travelCodes,
    "won",
    "turn-limit",
    "unknown-target",
    "group",
    "not-light",
    "state-condition",
    "policy-denied",
    "unavailable",
    "anchored",
    "space-only",
    "invalid-crossing",
    "wrong-placement",
    "not-held",
    "inaccessible",
    "full",
    "unknown-use",
    "same-object",
    "tool-unreachable",
    "target-unreachable",
    "tool-unsupported",
    "target-unsupported",
    "missing-physics",
    "unusable",
    "already-opened",
    "hints-off",
    "no-hint",
  ),
  reason: string,
};
export type PrivateGameRefusal = Decoded<typeof refusal>;
export type PrivateGameRefusalCode = PrivateGameRefusal["code"];

const hintLevel = choice("nudge", "pointer", "answer");
const hintRefusal = fields({ refusal: fields(refusal) });
const hintAnswer = fields({
  hint: fields({ level: hintLevel, cost: nonNegativeInteger, text: string }),
});
export function decodePrivateGameHint(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? hintRefusal(value, path) : hintAnswer(value, path);
}
export type PrivateGameHint = ReturnType<typeof decodePrivateGameHint>;

function look(value: unknown, path: string) {
  const { ok } = record(value, path);
  if (typeof ok !== "boolean") throw new ContractDecodeError(path, "expected a look result");
  if (!ok)
    return fields({ ok: () => false as const, code: choice(...travelCodes), reason: string })(
      value,
      path,
    );
  return fields(
    {
      ok: () => true as const,
      name: string,
      description: string,
      exits: list(fields({ name: string }, { to: string, destination: string })),
      entities: list(
        fields({ id: string, name: string, description: string }, { damageEventId: string }),
      ),
    },
    { spaceId: string },
  )(value, path);
}

const player = { gameId: string, guestId: string };
const score = { score: integer };
const scoreDetails = { maximumScore: positiveInteger, rank: string };
export const decodePrivateGameAnswer = fields(
  {
    ...player,
    ...score,
    turn: nonNegativeInteger,
    outcome: choice("playing", "won"),
    look,
    inventory: list(string),
  },
  {
    ...scoreDetails,
    refusal: fields(refusal),
    sounds: list(string),
    found: list(fields({ id: string, name: string })),
    changes: list(
      fields({
        kind: sound,
        text: string,
        cause: nonNegativeInteger,
        act: choice(...actions),
        position: nonNegativeInteger,
      }),
    ),
  },
);
export type PrivateGameAnswer = ReturnType<typeof decodePrivateGameAnswer>;

export const decodePrivateGameStart = fields(
  {
    answer: decodePrivateGameAnswer,
    identity: fields({ issuer: string, subject: string }),
  },
  { token: string },
);
export type PrivateGameStart = ReturnType<typeof decodePrivateGameStart>;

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

function positiveInteger(value: unknown, path: string) {
  const n = nonNegativeInteger(value, path);
  if (!n) throw new ContractDecodeError(path, "expected a positive integer");
  return n;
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

type PlayerResult<T> = Traced<T & { readonly callSequence?: number }>;

function callHeader(note: PrivateGameCallNote) {
  const bytes = new TextEncoder().encode(JSON.stringify(decodePrivateGameCallNote(note)));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export const decodePrivateGameScore = fields(score, scoreDetails);
export type PrivateGameScore = ReturnType<typeof decodePrivateGameScore>;
const explanation = fields(refusal, { rule: string });
export const decodePrivateGameWhy = fields({
  refusal: (value: unknown, path: string) => (value === null ? null : explanation(value, path)),
});
export type PrivateGameWhy = ReturnType<typeof decodePrivateGameWhy>;

const factKind = choice(
  "sensed",
  "moved",
  "pickup",
  "drop",
  "put",
  "use",
  "sound-stopped",
  "sound-returned",
);
function fact(value: unknown, path: string) {
  const kind = factKind(record(value, path).kind, path);
  switch (kind) {
    case "sensed":
      return fields({ kind: choice(kind), sense })(value, path);
    case "moved":
      return fields({ kind: choice(kind), spaceId: string })(value, path);
    case "pickup":
    case "drop":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    case "put":
      return fields({ kind: choice(kind), objectId: string, containerId: string })(value, path);
    case "use":
      return fields({ kind: choice(kind), targetId: string, use })(value, path);
    case "sound-stopped":
    case "sound-returned":
      return fields({ kind: sound })(value, path);
  }
}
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
export const decodePrivateGameWhyScore = fields({
  points: list(scorePoint),
});
export type PrivateGameWhyScore = ReturnType<typeof decodePrivateGameWhyScore>;

const visit = { place: string };
function entry(value: unknown, path: string) {
  const kind = literal(
    record(value, path).kind,
    ["started", "action", "hearing", "point", "undo", "start-over", "hint-request", "hint"],
    path,
  );
  switch (kind) {
    case "started":
      return fields({ kind: choice(kind), ...player }, visit)(value, path);
    case "action":
      return fields({ kind: choice(kind), action: normalizedAction }, visit)(value, path);
    case "hearing":
      return fields({ kind: choice(kind), cause: nonNegativeInteger, text: string, change: sound })(
        value,
        path,
      );
    case "hint-request":
      return fields({ kind: choice(kind) })(value, path);
    case "hint":
      return fields({
        kind: choice(kind),
        cause: positiveInteger,
        level: hintLevel,
        cost: nonNegativeInteger,
        text: string,
      })(value, path);
    case "point":
      return fields({ kind: choice(kind), ...point }, award)(value, path);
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
export const decodePrivateGameJournal = fields({
  journal: list(entry),
  refusals: list(explanation),
});
export const decodePrivateGameEventWhy = fields({ event: entry }, { cause: entry });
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
  ): Traced<T> {
    return traced(
      options,
      async (send) => {
        const route = path === inspectPath ? path : `/v1/private-games${path}`;
        const response = await send(new URL(route, this.origin), {
          method,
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

  start(token?: string, options?: PrivateGamePlayerOptions): PlayerResult<PrivateGameStart> {
    return this.request(options, "", token, decodePrivateGameStart, "POST");
  }
  act(
    gameId: string,
    token: string,
    action: PrivateGameAction,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/act`,
      token,
      decodePrivateGameAnswer,
      "POST",
      decodePrivateGameAction(action),
    );
  }
  current(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(options, gamePath(gameId), token, decodePrivateGameAnswer);
  }
  why(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhy> {
    return this.request(options, `${gamePath(gameId)}/why`, token, decodePrivateGameWhy);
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
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/undo`,
      token,
      decodePrivateGameAnswer,
      "POST",
    );
  }
  startOver(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/start-over`,
      token,
      decodePrivateGameAnswer,
      "POST",
    );
  }
  restart(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/restart`,
      token,
      decodePrivateGameAnswer,
      "POST",
    );
  }
}
