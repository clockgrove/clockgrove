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

function count(value: unknown) {
  return amount(value) && Number.isSafeInteger(value);
}

function modelCall(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 8) return false;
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
