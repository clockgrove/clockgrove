// What an act reads of a validated pack visitor policy: its spaces, the ways between them and its
// things. Each file of `declarations/` adds the fields of one feature, as the pack's reader does
// (packages/world-pack-sdk/docs/visitor-declarations.md).
export type * from "./declarations.generated.js";

export interface Description {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly proper?: true;
  readonly article?: string;
}

export interface VisitorExit {
  readonly name: string;
  readonly reverse?: string;
  readonly to: string;
  readonly way?: {
    readonly width?: "tight" | "ordinary" | "wide";
    readonly bears?: number;
    readonly gapMm?: number;
    readonly covers?: readonly string[];
    readonly climb?: true;
    /** Out of one person's reach: it takes a leg up (together.md). */
    readonly high?: true;
    /** It will not hold still for one person: someone must steady it (together.md). */
    readonly steady?: true;
    /** World minutes a character sent through it takes ([orders](../../docs/orders.md)). */
    readonly minutes?: number;
  };
}

export interface VisitorSpace extends Description {
  readonly exits: readonly VisitorExit[];
  readonly denyEntry?: string;
}

export interface VisitorEntity extends Description {}

/** Public fields of a validated pack visitor policy. */
// package-export
export interface VisitorMap {
  /** Per-look overrides for public IDs that would name several things. */
  readonly handles?: ReadonlyMap<string, string>;
  readonly entrySpaceId: string;
  readonly spaces: readonly VisitorSpace[];
  readonly entities: readonly VisitorEntity[];
  /**
   * What visitors brought into a hosted world (`broughtItem`), as if it followed `entities`. It is
   * a list of its own so that a new one never copies the pack's; the index of a map's items covers both.
   */
  readonly brought?: VisitorMap["entities"];
  /** What acts divided off or made, as if it followed `brought`; read from the state each time. */
  readonly heaps?: VisitorMap["entities"];
}
