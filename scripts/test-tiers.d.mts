// Types for scripts/test-tiers.mjs, which the TypeScript Vitest configs import.
export interface TierEntry {
  tier: 0 | 1 | 2;
  seconds: number;
  claim: string;
  reason?: string;
}
export function runsNativeWorldOwner(source: string): boolean;
export const root: string;
export const TIER_LIST: string;
export const TIERS: number[];
export const TEST_FILE: RegExp;
export function tierListDirectory(file: string): string | undefined;
export function readTierList(directory: string): Record<string, TierEntry>;
export function tierEntry(file: string): TierEntry | undefined;
export function selectedTiers(environment?: NodeJS.ProcessEnv): number[] | undefined;
export function outsideTier(
  configRoot: string,
  directories?: string[],
  options?: { argv?: string[]; environment?: NodeJS.ProcessEnv },
): string[];
