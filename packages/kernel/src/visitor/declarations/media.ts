declare module "../map.js" {
  interface VisitorEntity {
    readonly media?: {
      readonly kind: "recording" | "photograph" | "film";
      readonly transcript?: string;
      readonly description?: string;
      readonly assetId?: string;
      /** The file the pack carries for `assetId`, for the host's media desk; never in an event. */
      readonly file?: string;
      readonly playerId?: string;
      /** Absent, a photograph or film needs light and a recording doesn't. */
      readonly needsLight?: boolean;
      /** Any working thing the world names as some medium's player will do. */
      readonly needsPlayer?: true;
      /** A brought thing's desk item: its words are kept beside the journal, never in this map. */
      readonly mediaId?: string;
    };
  }
}

export type {};
