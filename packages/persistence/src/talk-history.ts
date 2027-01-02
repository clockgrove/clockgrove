// Only the in-process handoff from the store that sealed the turn can open its history.
export const talkHistory = new WeakMap<
  object,
  (row: Record<string, unknown>) => Promise<Uint8Array>
>();
