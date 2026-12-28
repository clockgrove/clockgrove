import type { Ledger, LedgerState } from "@clockgrove/media-factory/ports.js";

export function emptyLedgerState(): LedgerState {
  return {
    counts: { held: 0, passed: 0, matched: 0, refused: {} },
    spentMicrousd: 0,
    appeals: [],
    paintings: [],
  };
}

/** Counts, spend and appeals in process memory: they reset when the process restarts. */
export function memoryLedger(): Ledger {
  let saved: LedgerState | undefined;
  return {
    async load() {
      return saved === undefined ? undefined : structuredClone(saved);
    },
    async save(state) {
      saved = structuredClone(state);
    },
  };
}
