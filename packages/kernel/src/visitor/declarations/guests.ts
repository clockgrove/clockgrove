declare module "../map.js" {
  interface VisitorMap {
    /** How many visitors may have a place at once; absent, any number. */
    readonly maximumPlayers?: number;
  }
}

export type {};
