declare module "../map.js" {
  interface VisitorMap {
    readonly phaseLightWords?: Readonly<Record<string, string>>;
  }
  interface VisitorSpace {
    readonly lightWords?: string;
    readonly dark?: boolean;
    readonly darkWhen?: readonly (
      | { readonly phase: string }
      | {
          readonly thing: string;
          readonly state: "broken" | "opened" | "burning" | "gone";
          readonly value?: boolean;
        }
    )[];
    readonly lights?: readonly string[];
  }
  interface VisitorExit {
    readonly description?: string;
    readonly lit?: boolean;
    readonly showsDestination?: boolean;
    readonly destinationLesson?: string;
  }
  interface VisitorEntity {
    readonly light?: {
      readonly flame: boolean;
      readonly heat: boolean;
      readonly waterSensitive?: boolean;
    };
  }
}

export type {};
