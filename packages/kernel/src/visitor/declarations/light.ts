declare module "../map.js" {
  interface VisitorMap {
    readonly phaseLightWords?: Readonly<Record<string, string>>;
  }
  interface VisitorSpace {
    readonly lightWords?: string;
    readonly dark?: boolean;
    readonly lights?: readonly string[];
  }
  interface VisitorExit {
    readonly lit?: boolean;
    readonly showsDestination?: boolean;
    readonly destinationLesson?: string;
  }
  interface VisitorEntity {
    readonly light?: boolean;
  }
}

export type {};
