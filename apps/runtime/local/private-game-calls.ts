import type { ProtectedPayload } from "@clockgrove/contracts";
import { currentTrace } from "@clockgrove/persistence";
import type { GameEvent } from "@clockgrove/simulator";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function name(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function callNote(header: string | null, operation: string, maxBytes: number) {
  if (header === null) return { tool: operation, app: null, version: null, words: null };
  if (header.length > Math.ceil((maxBytes * 4) / 3)) return;
  const bytes = Buffer.from(header, "base64url");
  if (bytes.length > maxBytes || bytes.toString("base64url") !== header) return;
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!record(value) || Object.keys(value).length !== 4) return;
  const { tool, app, version, words } = value;
  if (name(tool) && name(app) && name(version) && typeof words === "string")
    return { tool, app, version, words };
  return undefined;
}

export type Note = NonNullable<ReturnType<typeof callNote>>;

export function callRecord(
  note: Note,
  outcome: string,
  prior = 0,
  journal: GameEvent[] = [],
  rule: string | null = null,
) {
  const trace = currentTrace();
  if (!trace) throw new Error("Private game request outside trace");
  const position = journal.length > prior ? prior + 1 : null;
  return {
    ...note,
    wordLength: note.words?.length ?? null,
    outcome,
    commandId: journal[prior]?.kind === "action" ? String(position) : null,
    journalPosition: position,
    points: journal.slice(prior).flatMap((event) => (event.kind === "point" ? [event.id] : [])),
    rule,
    traceId: trace.traceId,
  };
}

function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function count(value: unknown): value is number {
  return amount(value) && Number.isSafeInteger(value);
}

interface ModelCall {
  feature: string;
  requestedModel: string;
  servedModel: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  latencyMs: number;
  firstTextMs: number | null;
  input?: { privacyClass: ProtectedPayload["privacyClass"]; text: string };
}

function modelCall(value: unknown): value is ModelCall {
  if (!record(value)) return false;
  const { input } = value;
  if (Object.keys(value).length !== (input === undefined ? 8 : 9)) return false;
  if (
    input !== undefined &&
    (!record(input) ||
      Object.keys(input).length !== 2 ||
      (input.privacyClass !== "conversation" && input.privacyClass !== "private_cognition") ||
      !name(input.text))
  )
    return false;
  const {
    feature,
    requestedModel,
    servedModel,
    inputTokens,
    outputTokens,
    costUsd,
    latencyMs,
    firstTextMs,
  } = value;
  return (
    name(feature) &&
    name(requestedModel) &&
    name(servedModel) &&
    count(inputTokens) &&
    count(outputTokens) &&
    (costUsd === null || amount(costUsd)) &&
    amount(latencyMs) &&
    (firstTextMs === null || amount(firstTextMs))
  );
}

export function completion(value: unknown) {
  if (
    !record(value) ||
    Object.keys(value).some((key) => !["answerBytes", "elapsedMs", "modelCalls"].includes(key))
  )
    return;
  const { answerBytes, elapsedMs, modelCalls = [] } = value;
  if (
    count(answerBytes) &&
    amount(elapsedMs) &&
    Array.isArray(modelCalls) &&
    modelCalls.every(modelCall)
  )
    return { answerBytes, elapsedMs, modelCalls };
  return undefined;
}

function decimal(value: string) {
  return /^(0|[1-9]\d*)$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : -1;
}

export function page(params: URLSearchParams) {
  for (const key of params.keys()) {
    if ((key !== "after" && key !== "limit") || params.getAll(key).length !== 1) return;
  }
  const after = decimal(params.get("after") ?? "0");
  // Bound memory for full-size notes and completions. Default to half a page.
  const limit = decimal(params.get("limit") ?? "50");
  if (after >= 0 && limit >= 1 && limit <= 100) return { after, limit };
  return undefined;
}

export function promptEntry(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 1 || !record(value.entry)) return;
  const { gameId, callId } = value.entry;
  if (
    Object.keys(value.entry).length !== 2 ||
    typeof gameId !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(gameId) ||
    typeof callId !== "string" ||
    !/^[1-9]\d*\.[1-9]\d*$/u.test(callId)
  )
    return;
  const [sequence, ordinal] = callId.split(".");
  if (!Number.isSafeInteger(Number(sequence)) || !Number.isSafeInteger(Number(ordinal))) return;
  return { gameId, callId };
}
