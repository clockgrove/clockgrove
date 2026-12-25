declare module "../map.js" {
  interface VisitorMap {
    /** How long kinds of act take here, in milliseconds, instead of what their families say. */
    readonly actLengths?: Readonly<Record<string, number>>;
    /** What ends a wait early, where time moves with play. */
    readonly rousing?: readonly RousingEvent[];
  }
}

/** An event of the world that rouses someone who waits, and what they are told of it. */
// package-export
export interface RousingEvent {
  readonly event: string;
  readonly text: string;
  /** Fields of the event's payload, each with the value it must have. */
  readonly when?: Readonly<Record<string, string | number | boolean>>;
}
