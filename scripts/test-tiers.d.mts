// Types for scripts/test-tiers.mjs, which the TypeScript Vitest configs import.
export interface TierEntry {
  tier: 0 | 1 | 2;
  seconds: number;
  claim: string;
  reason?: string;
}
export const root: string;
export const TIER_LIST: string;
export const TIERS: number[];
export const TEST_FILE: RegExp;
export function tierListDirectory(file: string): string | undefined;
export const TIER_HEADER: RegExp;
export function readTierHeader(
  file: string,
): { entry: Partial<TierEntry>; problems: string[] } | undefined;
export function parseTierHeader(
  text: string,
): { entry: Partial<TierEntry>; problems: string[] } | undefined;
export function readListedTiers(directory: string): Record<string, TierEntry>;
export function readTierList(directory: string): Record<string, TierEntry>;
export function tierEntry(file: string): TierEntry | undefined;
export function selectedTiers(environment?: NodeJS.ProcessEnv): number[] | undefined;
export function outsideTier(
  configRoot: string,
  directories?: string[],
  options?: { argv?: string[]; environment?: NodeJS.ProcessEnv },
): string[];
export const OFF_RUNNER_TIMEOUT_FACTOR: number;
export const TIME_LIMIT_GRACE: number;
export function overrunFails(
  seconds: number,
  budget: number,
  environment?: NodeJS.ProcessEnv,
): boolean;
export function timeLimitsFail(environment?: NodeJS.ProcessEnv): boolean;
export function timeLimit(milliseconds: number, environment?: NodeJS.ProcessEnv): number;
