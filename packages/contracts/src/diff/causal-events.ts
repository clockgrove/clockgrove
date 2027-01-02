/** A material public event's place in a paired run, independent of generated journal IDs. */
export interface ComparedEventIdentity {
  readonly simulationTime: string;
  readonly type: string;
  readonly actorId: string | null;
  readonly targetId: string | null;
  readonly occurrence: number;
}

export interface ComparedEventSource {
  readonly eventId: string;
  readonly commandId: string;
  /** Command-level causes point to that command's first material event in the window. */
  readonly parents: readonly {
    readonly relation: "event-cause" | "command-cause" | "scheduled-by";
    readonly source: ComparedEventIdentity;
  }[];
}

export interface ComparedCausalEvents {
  readonly label: "consequence";
  readonly section: "causal-events";
  readonly status: "changed" | "unchanged";
  readonly through: string;
  readonly differences: readonly {
    readonly identity: ComparedEventIdentity;
    readonly control: ComparedEventSource | null;
    readonly preview: ComparedEventSource | null;
    readonly change: "added" | "removed" | "changed";
    readonly payloadChanged: boolean | null;
  }[];
  readonly nextCursor: string | null;
}
