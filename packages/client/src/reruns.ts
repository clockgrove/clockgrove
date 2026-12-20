import {
  type BrowserScope,
  ContractDecodeError,
  decodeBrowserScope,
  exactKeys,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "@clockgrove/contracts/client";
import { choice, type Decode, fieldsAt, list } from "./decode.js";
import { type Traced, type TraceOptions, traced } from "./trace.js";
import { refusalFrom } from "./world-client.js";

const fields = fieldsAt("modelRerun");
const rerunPath = "/v1/runtime/model-calls/rerun";
const budgetPath = "/v1/runtime/model-calls/rerun-budget";

export type ModelRerunFeature = "talk" | "decision";

export const MODEL_RERUN_REFUSAL_CODES = [
  "budget_refused",
  "unavailable",
  "invalid_pack",
  "authorization_refused",
  "inspection_rate_limited",
  "invalid_inspection_request",
] as const;
export type ModelRerunRefusalCode = (typeof MODEL_RERUN_REFUSAL_CODES)[number];

/**
 * For `invalid_pack`, `pack` is the pack validator's refusal code, and `path` and `message` name the
 * artifact field that failed and why, when the engine sends them.
 */
export interface ModelRerunRefusal {
  readonly status: "refused";
  readonly code: ModelRerunRefusalCode;
  readonly pack?: string;
  readonly path?: string;
  readonly message?: string;
}

// An inline pack over the request size limit is refused with 413 rather than 400.
const httpRefusals = {
  authorization_refused: [403],
  inspection_rate_limited: [429],
  invalid_inspection_request: [400, 413],
} as const satisfies Partial<Record<ModelRerunRefusalCode, readonly number[]>>;

function nullable<T>(decode: Decode<T>): Decode<T | null> {
  return (v, p) => (v === null ? null : decode(v, p));
}

function finite(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new ContractDecodeError(path, "expected a finite number");
  return value;
}

function amount(value: unknown, path: string) {
  if (finite(value, path) < 0)
    throw new ContractDecodeError(path, "expected a non-negative number");
  return value as number;
}

function dictionary<T>(decode: Decode<T>): Decode<Readonly<Record<string, T>>> {
  return (v, p) =>
    Object.fromEntries(
      Object.entries(record(v, p)).map(([k, item]) => [k, decode(item, `${p}.${k}`)]),
    );
}

const confidence = nullable(finite);
function decisionAnswer(value: unknown, path: string) {
  const type = literal(record(value, path).type, ["choice", "score", "boolean"], path);
  switch (type) {
    case "choice":
      return fields({ type: choice(type), label: string, confidence })(value, path);
    case "score":
      return fields({ type: choice(type), label: string, score: finite, confidence })(value, path);
    case "boolean":
      return fields({ type: choice(type), label: choice("true", "false"), confidence })(
        value,
        path,
      );
  }
}
export type ModelRerunDecisionAnswer = ReturnType<typeof decisionAnswer>;

const talkAnswer = fields(
  { reply: string },
  { command: nullable(fields({ capability: string, input: string })) },
);
export type ModelRerunTalkAnswer = ReturnType<typeof talkAnswer>;

const metrics = {
  model: nullable(string),
  tokens: fields({
    inputTokens: nullable(nonNegativeInteger),
    outputTokens: nullable(nonNegativeInteger),
  }),
  costMicrousd: nullable(nonNegativeInteger),
  latencyMs: nullable(amount),
};
const answers = dictionary(decisionAnswer);
const talkSample = fields({ answer: nullable(talkAnswer), ...metrics });
const decisionSample = fields({ answer: nullable(decisionAnswer), ...metrics }, { answers });
const talkRerun = fields({ alias: string, answer: nullable(talkAnswer), ...metrics });
const decisionRerun = fields(
  { alias: string, answer: nullable(decisionAnswer), ...metrics },
  { answers },
);

// JSON drops an undefined side (e.g. a recorded Talk request without system text), so either key
// may be missing; the field is then undefined.
function change(
  value: unknown,
  path: string,
): { readonly before: unknown; readonly after: unknown } {
  const sides = record(value, path);
  exactKeys(sides, [], ["before", "after"], path);
  return { before: sides.before, after: sides.after };
}
const requestDiff = fields({}, { alias: change, system: change, messages: change });
const counts = dictionary(nonNegativeInteger);

const talkSamples = fields(
  { status: choice("ok"), original: talkSample, reruns: list(talkRerun) },
  { requestDiff },
);
const decisionSamples = fields(
  {
    status: choice("ok"),
    original: decisionSample,
    reruns: list(decisionRerun),
    frequencies: counts,
    namedFrequencies: dictionary(counts),
  },
  { requestDiff },
);
export type ModelRerunTalkSamples = ReturnType<typeof talkSamples>;
export type ModelRerunDecisionSamples = ReturnType<typeof decisionSamples>;
export type ModelRerunSamples = ModelRerunTalkSamples | ModelRerunDecisionSamples;
export type ModelRerunAnswer = ModelRerunSamples | ModelRerunRefusal;

/** Decodes a 200 rerun answer for the requested feature. */
export function decodeModelRerunAnswer(
  value: unknown,
  feature: ModelRerunFeature,
  path = "modelRerun",
): ModelRerunAnswer {
  const status = literal(
    record(value, path).status,
    ["ok", "budget_refused", "unavailable", "invalid_pack"],
    `${path}.status`,
  );
  switch (status) {
    case "ok":
      return feature === "talk" ? talkSamples(value, path) : decisionSamples(value, path);
    case "budget_refused":
    case "unavailable":
      fields({ status: choice(status) })(value, path);
      return { status: "refused", code: status };
    case "invalid_pack": {
      const { refusal } = fields({ status: choice(status), refusal: record })(value, path);
      const at = `${path}.refusal`;
      return {
        status: "refused",
        code: status,
        pack: string(refusal.code, `${at}.code`),
        ...(refusal.path === undefined ? {} : { path: string(refusal.path, `${at}.path`) }),
        ...(refusal.message === undefined
          ? {}
          : { message: string(refusal.message, `${at}.message`) }),
      };
    }
  }
}

export type ModelRerunBudget = { readonly status: "ok"; readonly limitMicrousd: number };
export type ModelRerunBudgetAnswer = ModelRerunBudget | ModelRerunRefusal;

export function decodeModelRerunBudget(
  value: unknown,
  path = "modelRerunBudget",
): ModelRerunBudget {
  return fields({ status: choice("ok"), limitMicrousd: nonNegativeInteger })(value, path);
}

/** The refusal an inspector route answers with an HTTP error, or undefined for any other error. */
export function modelRerunRefusal(status: number, body: unknown): ModelRerunRefusal | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { error } = body as { error?: unknown };
  for (const [code, statuses] of Object.entries(httpRefusals))
    if (error === code && (statuses as readonly number[]).includes(status))
      return { status: "refused", code: code as keyof typeof httpRefusals };
  return undefined;
}

export interface ModelRerunVariant {
  readonly alias?: string;
  readonly system?: string;
  readonly pack?: { readonly artifact: unknown; readonly source: unknown };
}

export interface ModelRerunRequest {
  readonly feature: ModelRerunFeature;
  readonly callId: string;
  readonly count: number;
  /** Sent in order, one route call each; omitted, the recorded request is sent once. */
  readonly variants?: readonly ModelRerunVariant[];
}

export interface ModelRerunResult {
  readonly feature: ModelRerunFeature;
  readonly callId: string;
  readonly variants: readonly {
    readonly variant: ModelRerunVariant;
    readonly answer: ModelRerunAnswer;
  }[];
}

function variantBody({ alias, system, pack }: ModelRerunVariant) {
  if (system !== undefined && typeof system !== "string")
    throw new ContractDecodeError("system", "expected a string");
  return {
    ...(alias === undefined ? {} : { alias: string(alias, "alias") }),
    ...(system === undefined ? {} : { system }),
    ...(pack === undefined ? {} : { pack: { artifact: pack.artifact, source: pack.source } }),
  };
}

export class ModelRerunClient {
  constructor(
    readonly origin: string,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  private async post<T>(
    send: typeof fetch,
    route: string,
    credential: string,
    body: object,
    decode: (value: unknown) => T,
  ): Promise<T | ModelRerunRefusal> {
    const response = await send(new URL(route, this.origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${string(credential, "credential")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      let json: unknown;
      try {
        json = await response.clone().json();
      } catch {}
      const refusal = modelRerunRefusal(response.status, json);
      if (refusal) return refusal;
      throw await refusalFrom(response);
    }
    return decode(await response.json());
  }

  /** Samples a recorded model call again, once per variant; the world's preview budget is cumulative. */
  rerun(
    scope: BrowserScope,
    request: ModelRerunRequest,
    credential: string,
    options?: TraceOptions,
  ): Traced<ModelRerunResult> {
    const ids = decodeBrowserScope(scope);
    const feature = literal(request.feature, ["talk", "decision"], "feature");
    const callId = string(request.callId, "callId");
    const count = nonNegativeInteger(request.count, "count");
    // Each variant is copied with its body now, so a caller mutating its array while the requests
    // are pending cannot relabel the answers.
    const sends = (request.variants ?? [{}]).map((variant) => {
      const own = variantBody(variant);
      return { variant: own, body: { version: 1, ...ids, feature, callId, count, ...own } };
    });
    return traced(
      options,
      async (send) => {
        const results = [];
        for (const { variant, body } of sends) {
          const answer = await this.post(send, rerunPath, credential, body, (value) =>
            decodeModelRerunAnswer(value, feature),
          );
          results.push({ variant, answer });
        }
        return { feature, callId, variants: results };
      },
      this.fetch,
    );
  }

  /** Sets the world's cumulative preview limit; previous spend is kept. */
  setBudget(
    scope: BrowserScope,
    limitMicrousd: number,
    credential: string,
    options?: TraceOptions,
  ): Traced<ModelRerunBudgetAnswer> {
    const body = {
      version: 1,
      ...decodeBrowserScope(scope),
      limitMicrousd: nonNegativeInteger(limitMicrousd, "limitMicrousd"),
    };
    return traced(
      options,
      (send) =>
        this.post(send, budgetPath, credential, body, (value) => decodeModelRerunBudget(value)),
      this.fetch,
    );
  }
}
