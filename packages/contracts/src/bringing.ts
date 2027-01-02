import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  integer,
  literal,
  optional,
  record,
  string,
} from "./validation.js";

/** What a visitor may bring into a world. */
export const BRING_KINDS = ["photograph", "recording"] as const;
export type BringKind = (typeof BRING_KINDS)[number];

/** Ordered from least to most permissive. */
export const BRING_LEVELS = ["off", "words", "full"] as const;
export type BringLevel = (typeof BRING_LEVELS)[number];

export const BRING_SEARCH = ["room", "world"] as const;
export type BringSearch = (typeof BRING_SEARCH)[number];

/** Always run on brought media; a pack cannot name, disable or replace them. */
export const BRING_FIXED_CHECKS = ["sexual_minors", "personal_details"] as const;

export const BRING_FILTERS = ["violence", "hate", "bad_language"] as const;
export type BringFilter = (typeof BRING_FILTERS)[number];

export interface PhotographRule {
  readonly becomes: string;
  readonly needsLight: boolean;
  readonly perVisitor: number;
  readonly worldTotal: number;
}
export interface RecordingRule {
  readonly becomes: string;
  readonly needsPlayer: boolean;
  readonly perVisitor: number;
  readonly worldTotal: number;
}
/** `badLanguage` null means the filter is off. */
export interface BringFilters {
  readonly violence: boolean;
  readonly hate: boolean;
  readonly badLanguage: readonly string[] | null;
}
/** A pack's declaration, as parsed by the world-pack SDK. */
export interface BringingPolicy {
  readonly level: BringLevel;
  readonly search: BringSearch;
  readonly photograph?: PhotographRule;
  readonly recording?: RecordingRule;
  readonly filters: BringFilters;
}
interface BringLimitsCap {
  readonly perVisitor?: number;
  readonly worldTotal?: number;
}
/** The deployment's ceiling: it can only lower. */
export interface BringingCap {
  readonly level?: BringLevel;
  readonly photograph?: BringLimitsCap;
  readonly recording?: BringLimitsCap;
}
/** What the Settings read reports. */
export interface BringingView extends BringingPolicy {
  readonly checks: readonly string[];
}

function positiveInteger(value: unknown, path: string): number {
  const decoded = integer(value, path);
  if (decoded < 1) throw new ContractDecodeError(path, "expected a positive integer");
  return decoded;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}

function decodeLimitsCap(value: unknown, path: string): BringLimitsCap {
  const v = record(value, path);
  exactKeys(v, [], ["perVisitor", "worldTotal"], path);
  const perVisitor = optional(v, "perVisitor", positiveInteger, path);
  const worldTotal = optional(v, "worldTotal", positiveInteger, path);
  return freeze({
    ...(perVisitor === undefined ? {} : { perVisitor }),
    ...(worldTotal === undefined ? {} : { worldTotal }),
  });
}

export function decodeBringingCap(value: unknown, path: string): BringingCap {
  const v = record(value, path);
  exactKeys(v, [], ["level", ...BRING_KINDS], path);
  const level = optional(v, "level", (l, p) => literal(l, BRING_LEVELS, p), path);
  const photograph = optional(v, "photograph", decodeLimitsCap, path);
  const recording = optional(v, "recording", decodeLimitsCap, path);
  return freeze({
    ...(level === undefined ? {} : { level }),
    ...(photograph === undefined ? {} : { photograph }),
    ...(recording === undefined ? {} : { recording }),
  });
}

function lowerLevel(a: BringLevel, b: BringLevel | undefined): BringLevel {
  if (b === undefined) return a;
  return BRING_LEVELS.indexOf(b) < BRING_LEVELS.indexOf(a) ? b : a;
}

function capRule<R extends PhotographRule | RecordingRule>(
  rule: R,
  cap: BringLimitsCap | undefined,
): R {
  const worldTotal = Math.min(rule.worldTotal, cap?.worldTotal ?? rule.worldTotal);
  const perVisitor = Math.min(rule.perVisitor, cap?.perVisitor ?? rule.perVisitor, worldTotal);
  return freeze({ ...rule, perVisitor, worldTotal });
}

function freezeFilters(filters: BringFilters): BringFilters {
  return freeze({
    violence: filters.violence,
    hate: filters.hate,
    badLanguage: filters.badLanguage === null ? null : freeze([...filters.badLanguage]),
  });
}

/** The effective rules: a cap never raises anything, and "off" carries no kinds. */
export function capBringing(policy: BringingPolicy, cap: BringingCap | undefined): BringingView {
  const level = lowerLevel(policy.level, cap?.level);
  const filters = freezeFilters(policy.filters);
  const on: Record<BringFilter, boolean> = {
    violence: filters.violence,
    hate: filters.hate,
    bad_language: filters.badLanguage !== null,
  };
  const checks = freeze([...BRING_FIXED_CHECKS, ...BRING_FILTERS.filter((f) => on[f])]);
  const photograph =
    level === "off" || policy.photograph === undefined
      ? undefined
      : capRule(policy.photograph, cap?.photograph);
  const recording =
    level === "off" || policy.recording === undefined
      ? undefined
      : capRule(policy.recording, cap?.recording);
  return freeze({
    level,
    search: policy.search,
    ...(photograph === undefined ? {} : { photograph }),
    ...(recording === undefined ? {} : { recording }),
    filters,
    checks,
  });
}

function decodePhotographRule(value: unknown, path: string): PhotographRule {
  const v = record(value, path);
  exactKeys(v, ["becomes", "needsLight", "perVisitor", "worldTotal"], [], path);
  return freeze({
    becomes: string(v.becomes, `${path}.becomes`),
    needsLight: boolean(v.needsLight, `${path}.needsLight`),
    perVisitor: positiveInteger(v.perVisitor, `${path}.perVisitor`),
    worldTotal: positiveInteger(v.worldTotal, `${path}.worldTotal`),
  });
}

function decodeRecordingRule(value: unknown, path: string): RecordingRule {
  const v = record(value, path);
  exactKeys(v, ["becomes", "needsPlayer", "perVisitor", "worldTotal"], [], path);
  return freeze({
    becomes: string(v.becomes, `${path}.becomes`),
    needsPlayer: boolean(v.needsPlayer, `${path}.needsPlayer`),
    perVisitor: positiveInteger(v.perVisitor, `${path}.perVisitor`),
    worldTotal: positiveInteger(v.worldTotal, `${path}.worldTotal`),
  });
}

function decodeFilters(value: unknown, path: string): BringFilters {
  const v = record(value, path);
  exactKeys(v, ["violence", "hate", "badLanguage"], [], path);
  return freeze({
    violence: boolean(v.violence, `${path}.violence`),
    hate: boolean(v.hate, `${path}.hate`),
    badLanguage:
      v.badLanguage === null ? null : array(v.badLanguage, `${path}.badLanguage`, string),
  });
}

export function decodeBringingView(value: unknown, path: string): BringingView {
  const v = record(value, path);
  exactKeys(v, ["level", "search", "filters", "checks"], ["photograph", "recording"], path);
  const photograph = optional(v, "photograph", decodePhotographRule, path);
  const recording = optional(v, "recording", decodeRecordingRule, path);
  return freeze({
    level: literal(v.level, BRING_LEVELS, `${path}.level`),
    search: literal(v.search, BRING_SEARCH, `${path}.search`),
    ...(photograph === undefined ? {} : { photograph }),
    ...(recording === undefined ? {} : { recording }),
    filters: decodeFilters(v.filters, `${path}.filters`),
    checks: array(v.checks, `${path}.checks`, string),
  });
}
