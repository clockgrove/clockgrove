import {
  BRING_FIXED_CHECKS,
  BRING_LEVELS,
  BRING_SEARCH,
  type BringFilters,
  type BringingPolicy,
  type BringLevel,
  type BringSearch,
  type PhotographRule,
  type RecordingRule,
} from "@clockgrove/contracts";
import { fail } from "./errors.js";
import { deepFreeze } from "./validation/collections.js";
import { compareText, isRecord, type Rec, text } from "./validation/shape.js";

const RULE_KEYS = {
  photograph: ["becomes", "needsLight", "perVisitor", "worldTotal"],
  recording: ["becomes", "needsPlayer", "perVisitor", "worldTotal"],
} as const;
const FILTER_KEYS = ["violence", "hate", "badLanguage"];
// Decision: the world signs the list into each player-media intake request, which the world takes only
// up to 4,096 characters; 2,048 bytes of list leave room for the other claims at their longest.
const MAX_WORDS_JSON_BYTES = 2048;

// Every refusal here is INVALID_POLICY, so keys are checked locally rather than with `exact`.
function record(value: unknown, path: string, allowed: readonly string[], refuse: string): Rec {
  if (!isRecord(value)) fail("INVALID_POLICY", path, "expected a record");
  for (const key of Object.keys(value).sort(compareText))
    if (!allowed.includes(key)) fail("INVALID_POLICY", `${path}.${key}`, refuse);
  return value;
}

function required(value: Rec, key: string, path: string): unknown {
  if (!Object.hasOwn(value, key)) fail("INVALID_POLICY", `${path}.${key}`, "missing field");
  return value[key];
}

function choice<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const found = allowed.find((item) => item === value);
  if (found === undefined) fail("INVALID_POLICY", path, `expected ${allowed.join(", ")}`);
  return found;
}

function flag(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail("INVALID_POLICY", path, "expected a boolean");
  return value;
}

function count(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    fail("INVALID_POLICY", path, "expected a positive integer");
  return value as number;
}

function rule(kind: "photograph", value: unknown, path: string): PhotographRule;
function rule(kind: "recording", value: unknown, path: string): RecordingRule;
function rule(
  kind: "photograph" | "recording",
  value: unknown,
  path: string,
): PhotographRule | RecordingRule {
  const raw = record(value, path, RULE_KEYS[kind], `not allowed on a ${kind}`);
  const becomes = text(required(raw, "becomes", path), `${path}.becomes`, "INVALID_POLICY");
  if (becomes.length > 80)
    fail("INVALID_POLICY", `${path}.becomes`, "expected at most 80 characters");
  const needs = kind === "photograph" ? "needsLight" : "needsPlayer";
  const needed = flag(required(raw, needs, path), `${path}.${needs}`);
  const perVisitor = count(required(raw, "perVisitor", path), `${path}.perVisitor`);
  const worldTotal = count(required(raw, "worldTotal", path), `${path}.worldTotal`);
  if (perVisitor > worldTotal)
    fail("INVALID_POLICY", `${path}.perVisitor`, "expected at most worldTotal");
  return kind === "photograph"
    ? { becomes, needsLight: needed, perVisitor, worldTotal }
    : { becomes, needsPlayer: needed, perVisitor, worldTotal };
}

function words(value: unknown, path: string): string[] {
  const raw = record(value, path, ["words"], "expected only words");
  const list = required(raw, "words", path);
  if (!Array.isArray(list) || list.length === 0)
    fail("INVALID_POLICY", `${path}.words`, "expected at least one word");
  const seen = new Set<string>();
  const checked = list.map((item, i) => {
    const word = text(item, `${path}.words[${i}]`, "INVALID_POLICY");
    const key = word.toLowerCase();
    if (seen.has(key)) fail("INVALID_POLICY", `${path}.words[${i}]`, "duplicate word");
    seen.add(key);
    return word;
  });
  if (new TextEncoder().encode(JSON.stringify(checked)).byteLength > MAX_WORDS_JSON_BYTES)
    fail(
      "INVALID_POLICY",
      `${path}.words`,
      `expected at most ${MAX_WORDS_JSON_BYTES} bytes of words as JSON`,
    );
  return checked;
}

function filters(value: unknown, path: string): BringFilters {
  const raw = record(
    value,
    path,
    FILTER_KEYS,
    `the fixed checks ${BRING_FIXED_CHECKS.join(", ")} always run and cannot be configured; filters list only violence, hate and badLanguage`,
  );
  return {
    violence: Object.hasOwn(raw, "violence") ? flag(raw.violence, `${path}.violence`) : false,
    hate: Object.hasOwn(raw, "hate") ? flag(raw.hate, `${path}.hate`) : false,
    badLanguage: Object.hasOwn(raw, "badLanguage")
      ? words(raw.badLanguage, `${path}.badLanguage`)
      : null,
  };
}

/** Parse a visitor policy's `bringing` declaration; `path` is the policy's own path. */
export function parseBringing(value: unknown, path: string): BringingPolicy {
  const at = `${path}.bringing`;
  const raw = record(
    value,
    at,
    ["level", "search", "photograph", "recording", "filters"],
    "unknown field",
  );
  const level: BringLevel = choice(required(raw, "level", at), `${at}.level`, BRING_LEVELS);
  const search: BringSearch = Object.hasOwn(raw, "search")
    ? choice(raw.search, `${at}.search`, BRING_SEARCH)
    : "room";
  const photograph = Object.hasOwn(raw, "photograph")
    ? rule("photograph", raw.photograph, `${at}.photograph`)
    : undefined;
  const recording = Object.hasOwn(raw, "recording")
    ? rule("recording", raw.recording, `${at}.recording`)
    : undefined;
  const chosen = Object.hasOwn(raw, "filters")
    ? filters(raw.filters, `${at}.filters`)
    : { violence: false, hate: false, badLanguage: null };
  const kinds = photograph !== undefined || recording !== undefined;
  if (level === "off" && kinds)
    fail(
      "INVALID_POLICY",
      `${at}.level`,
      "off brings nothing: remove photograph and recording, or choose words or full",
    );
  if (level === "off" && (chosen.violence || chosen.hate || chosen.badLanguage !== null))
    fail("INVALID_POLICY", `${at}.filters`, "off brings nothing: turn every filter off");
  if (level !== "off" && !kinds)
    fail("INVALID_POLICY", at, `expected photograph or recording at level ${level}`);
  return deepFreeze<BringingPolicy>({
    level,
    search,
    ...(photograph !== undefined && { photograph }),
    ...(recording !== undefined && { recording }),
    filters: chosen,
  });
}
