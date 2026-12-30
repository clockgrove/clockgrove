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
import { fail, type Report, readEach, readTogether } from "./errors.js";
import { deepFreeze } from "./validation/collections.js";
import { compareText, isRecord, type Rec, text } from "./validation/shape.js";

const RULE_KEYS = {
  photograph: ["becomes", "needsLight", "perVisitor", "worldTotal"],
  recording: ["becomes", "needsPlayer", "perVisitor", "worldTotal"],
} as const;
const FILTER_KEYS = ["violence", "hate", "badLanguage"];
// Retain the pack’s 2 KiB limit to bound filter policy in each check request.
const MAX_WORDS_JSON_BYTES = 2048;

// Every refusal here is INVALID_POLICY, so keys are checked locally rather than with `exact`.
function record(
  value: unknown,
  path: string,
  allowed: readonly string[],
  refuse: string,
  report: Report,
): Rec {
  if (!isRecord(value)) fail("INVALID_POLICY", path, "expected a record");
  for (const key of Object.keys(value).sort(compareText))
    if (!allowed.includes(key)) report("INVALID_POLICY", `${path}.${key}`, refuse);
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
  return readTogether<PhotographRule | RecordingRule>((attempt, report) => {
    const raw = record(value, path, RULE_KEYS[kind], `not allowed on a ${kind}`, report);
    const field = <T>(key: string, read: (value: unknown, at: string) => T) =>
      attempt(() => read(required(raw, key, path), `${path}.${key}`));
    const becomes = field("becomes", (value, at) => {
      const words = text(value, at, "INVALID_POLICY");
      if (words.length > 80) fail("INVALID_POLICY", at, "expected at most 80 characters");
      return words;
    });
    const needs = kind === "photograph" ? "needsLight" : "needsPlayer";
    const needed = field(needs, flag);
    const perVisitor = field("perVisitor", count);
    const worldTotal = field("worldTotal", count);
    if (perVisitor !== undefined && worldTotal !== undefined && perVisitor > worldTotal)
      report("INVALID_POLICY", `${path}.perVisitor`, "expected at most worldTotal");
    return kind === "photograph"
      ? { becomes, needsLight: needed, perVisitor, worldTotal }
      : { becomes, needsPlayer: needed, perVisitor, worldTotal };
  });
}

function words(value: unknown, path: string): string[] {
  return readTogether<string[]>((_, report) => {
    const raw = record(value, path, ["words"], "expected only words", report);
    const list = required(raw, "words", path);
    if (!Array.isArray(list) || list.length === 0)
      return fail("INVALID_POLICY", `${path}.words`, "expected at least one word");
    const seen = new Set<string>();
    const checked = readEach(list, (item, i) => {
      const word = text(item, `${path}.words[${i}]`, "INVALID_POLICY");
      const key = word.toLowerCase();
      if (seen.has(key)) fail("INVALID_POLICY", `${path}.words[${i}]`, "duplicate word");
      seen.add(key);
      return word;
    });
    if (new TextEncoder().encode(JSON.stringify(checked)).byteLength > MAX_WORDS_JSON_BYTES)
      report(
        "INVALID_POLICY",
        `${path}.words`,
        `expected at most ${MAX_WORDS_JSON_BYTES} bytes of words as JSON`,
      );
    return checked;
  });
}

function filters(value: unknown, path: string): BringFilters {
  return readTogether<BringFilters>((attempt, report) => {
    const raw = record(
      value,
      path,
      FILTER_KEYS,
      `the fixed checks ${BRING_FIXED_CHECKS.join(", ")} always run and cannot be configured; filters list only violence, hate and badLanguage`,
      report,
    );
    const field = <T>(key: string, read: (value: unknown, at: string) => T, without: T) =>
      Object.hasOwn(raw, key) ? attempt(() => read(raw[key], `${path}.${key}`)) : without;
    return {
      violence: field("violence", flag, false),
      hate: field("hate", flag, false),
      badLanguage: field<string[] | null>("badLanguage", words, null),
    };
  });
}

/** Parse a visitor policy's `bringing` declaration; `path` is the policy's own path. */
export function parseBringing(value: unknown, path: string): BringingPolicy {
  const at = `${path}.bringing`;
  return deepFreeze(
    readTogether<BringingPolicy>((attempt, report) => {
      const raw = record(
        value,
        at,
        ["level", "search", "photograph", "recording", "filters"],
        "unknown field",
        report,
      );
      const field = <T>(key: string, read: (value: unknown, at: string) => T) =>
        Object.hasOwn(raw, key) ? attempt(() => read(raw[key], `${at}.${key}`)) : undefined;
      const level = attempt(() =>
        choice<BringLevel>(required(raw, "level", at), `${at}.level`, BRING_LEVELS),
      );
      const search: BringSearch =
        field("search", (value, path) => choice(value, path, BRING_SEARCH)) ?? "room";
      const photograph = field("photograph", (value, path) => rule("photograph", value, path));
      const recording = field("recording", (value, path) => rule("recording", value, path));
      const chosen = field("filters", filters) ?? {
        violence: false,
        hate: false,
        badLanguage: null,
      };
      const kinds = Object.hasOwn(raw, "photograph") || Object.hasOwn(raw, "recording");
      if (level === "off" && kinds)
        report(
          "INVALID_POLICY",
          `${at}.level`,
          "off brings nothing: remove photograph and recording, or choose words or full",
        );
      if (level === "off" && (chosen.violence || chosen.hate || chosen.badLanguage !== null))
        report("INVALID_POLICY", `${at}.filters`, "off brings nothing: turn every filter off");
      if (level && level !== "off" && !kinds)
        report("INVALID_POLICY", at, `expected photograph or recording at level ${level}`);
      return {
        level,
        search,
        ...(photograph && { photograph }),
        ...(recording && { recording }),
        filters: chosen,
      };
    }),
  );
}
