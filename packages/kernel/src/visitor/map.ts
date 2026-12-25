import type { BringingPolicy } from "@clockgrove/contracts";
import type {
  AmountsPolicy,
  CommonsPolicy,
  GameDeclaration,
  OwnershipPolicy,
} from "@clockgrove/domain";
import type { StandingSound } from "../standing-sounds.js";
import type { FactSense } from "./plain-facts.js";
import type { VisitorMobility } from "./possessions.js";

export interface Description {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly proper?: true;
  readonly article?: string;
}

/** An event of the world that rouses someone who waits, and what they are told of it. */
export interface RousingEvent {
  readonly event: string;
  readonly text: string;
  /** Fields of the event's payload, each with the value it must have. */
  readonly when?: Readonly<Record<string, string | number | boolean>>;
}

/** Public fields of a validated pack visitor policy. */
export interface VisitorMap {
  readonly stateConditions?: readonly {
    readonly entityId: string;
    readonly state: "found" | "marked" | "broken" | "opened" | "consumed";
    readonly actions?: readonly (ObjectUse | "listen" | "touch" | "referee")[];
    readonly dark?: boolean;
    readonly soundId?: string;
    readonly reason: string;
  }[];
  readonly standingSounds?: readonly StandingSound[];
  readonly mobility?: VisitorMobility;
  readonly commons?: CommonsPolicy;
  /** Whose things are whose, as the world's behaviour policy says ([ownership](../../../domain/docs/ownership.md)). */
  readonly ownership?: OwnershipPolicy;
  /**
   * More than one player has been in the world, so harm to what is another's needs their yes
   * (`withOwners`). Absent, no one's is asked.
   */
  readonly consent?: true;
  /** The games the pack declares ([games](../../../domain/docs/games.md)). */
  readonly games?: readonly GameDeclaration[];
  /** What people here can know how to do ([people](../../../domain/docs/people.md)). */
  readonly knowHow?: readonly {
    readonly id: string;
    readonly name: string;
    /** The uses only those who know it may do. */
    readonly opens: readonly { readonly use: ObjectUse; readonly targetId: string }[];
    readonly readIn?: readonly string[];
    readonly workedOutBy?: { readonly use: ObjectUse; readonly targetId: string };
  }[];
  /** Each act of work takes `restMs` of world time to rest from, and `limit` of them wear one out. */
  readonly tiredness?: { readonly limit: number; readonly restMs: number };
  /** The world opts into carrying ([carrying](../../docs/carrying.md)). */
  readonly carrying?: true;
  readonly entrySpaceId: string;
  /** How many visitors may have a place at once; absent, any number. */
  readonly maximumPlayers?: number;
  /** How long kinds of act take here, in milliseconds, instead of what their families say. */
  readonly actLengths?: Readonly<Record<string, number>>;
  /** What ends a wait early, where time moves with play. */
  readonly rousing?: readonly RousingEvent[];
  readonly spaces: readonly (Description & {
    readonly exits: readonly {
      readonly name: string;
      readonly lit?: boolean;
      readonly reverse?: string;
      readonly to: string;
      readonly way?: {
        readonly width?: "tight" | "ordinary" | "wide";
        readonly bears?: number;
        readonly climb?: true;
        /** Out of one person's reach: it takes a leg up (together.md). */
        readonly high?: true;
        /** It will not hold still for one person: someone must steady it (together.md). */
        readonly steady?: true;
        /** World minutes a character sent through it takes ([orders](../../docs/orders.md)). */
        readonly minutes?: number;
      };
    }[];
    readonly dark?: boolean;
    readonly lights?: readonly string[];
    readonly denyEntry?: string;
  })[];
  /** What visitors may bring into the world, from the pack's visitor policy. */
  readonly bringing?: BringingPolicy;
  readonly entities: readonly (Description & {
    readonly light?: boolean;
    readonly discoverBy?: "listen" | "touch";
    readonly group?: string;
    readonly toolUses?: readonly ObjectUse[];
    readonly targetUses?: readonly ObjectUse[];
    readonly visitorUses?: readonly ObjectUse[];
    readonly irreversible?: boolean;
    readonly irreversibleUses?: readonly ObjectUse[];
    /** A character's own rules for what visitors offer it and ask of it. */
    readonly manner?: {
      readonly wants?: readonly string[];
      readonly keeps?: readonly string[];
      readonly heeds?: readonly AskedActKind[];
    };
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
  })[];
  /**
   * What visitors brought into a hosted world (`broughtItem`), as if it followed `entities`. It is
   * a list of its own so that a new one never copies the pack's; the index of a map's items covers both.
   */
  readonly brought?: VisitorMap["entities"];
  /**
   * The senses its visitors' bodies have, when they lack any. Without sight a look names what is
   * there and describes none of it.
   */
  readonly bodySenses?: readonly FactSense[];
  /** The kinds of the world's behaviour policy that come in amounts (`withAmounts`). */
  readonly amounts?: AmountsPolicy;
  /** What acts divided off or made, as if it followed `brought`; read from the state each time. */
  readonly heaps?: VisitorMap["entities"];
}

export type ObjectUse = "strike" | "pry" | "open" | "consume";

/** What a visitor may ask a character to do. */
export type AskedActKind = "go" | "take" | "drop" | "give" | "use" | "teach" | "lift";
