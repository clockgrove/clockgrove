// Types for scripts/test-tiers.mjs, which the TypeScript Vitest configs import.
export interface TierEntry {
  tier: 0 | 1 | 2;
  seconds: number;
  claim: string;
  reason?: string;
  limit?: 30;
}
export const root: string;
export const TIER_LIST: string;
export const TIERS: number[];
export const TEST_FILE: RegExp;
export function tierListDirectory(file: string, checkout?: string): string | undefined;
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
export function shareOfFiles<File extends { name: string; seconds: number }>(
  files: File[],
  share: { index: number; count: number },
  tier1Directory?: string,
): File[];
export function selectedTiers(environment?: NodeJS.ProcessEnv): number[] | undefined;
export function outsideTier(
  configRoot: string,
  directories?: string[],
  options?: { argv?: string[]; environment?: NodeJS.ProcessEnv },
): string[];
export const TIMEOUT_FACTOR: number;
export function timeLimit(milliseconds: number): number;
