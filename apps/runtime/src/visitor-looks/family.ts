import type { InstalledVisitorPolicy, RuntimeAuthorizationContext } from "@clockgrove/application";
import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { lookAsVisitor, VisitorMap, VisitorObserver } from "@clockgrove/kernel";
import type {
  currentVisitorAnchor,
  currentVisitorSenses,
  InstalledWorldResources,
  PlaceGlance,
  PostgreSqlClient,
} from "@clockgrove/persistence";

/**
 * The families of visitor act that add to a player's look. Each file in `families/` adds its own id
 * here, and nothing else does.
 */
// biome-ignore lint/suspicious/noEmptyInterface: each family's file adds its id
export interface LookFamilies {}

/** What a look carries beside the kernel's view. Each family's file adds the fields it gives. */
// biome-ignore lint/suspicious/noEmptyInterface: each family's file adds its fields
export interface LookFields {}

/**
 * Reads of a family's own beside the look, such as a plot's state, by the name the place's owner
 * answers them under. Each family's file adds what its read is asked and answers.
 */
// biome-ignore lint/suspicious/noEmptyInterface: each family's file adds its reads
export interface LookReads {}

type View = ReturnType<typeof lookAsVisitor>;

export type VisitorLook = View & {
  readonly [Field in keyof LookFields]?: LookFields[Field];
};

/** A visitor as others see them. */
export interface PublicVisitor {
  readonly id: string;
  readonly name: string;
  readonly kind: "visitor";
}

/** A sound change as the journal recorded it: which sound, where it was heard and from which exit. */
export interface HeardChange {
  readonly soundId: string;
  readonly spaceId: SpaceId;
  readonly exit: string | undefined;
}

/** Where the visitor is and what they have sensed. */
export interface Standing {
  readonly anchor: SpaceId | null;
  readonly history: Awaited<ReturnType<typeof currentVisitorSenses>> | undefined;
  readonly changed: ReadonlyMap<string, HeardChange>;
}

/** What the pack's map becomes this persona's by. */
export interface MapSight {
  readonly state: WorldState;
  readonly personaId: WorldPersonaId;
  readonly anchor: SpaceId | null;
  readonly brought: PlaceGlance["brought"];
}

/** What the visitor sees by: the map as it is to them, where they stand, hold and have found. */
export interface Sight extends Standing {
  readonly policy: VisitorMap;
  readonly observer: VisitorObserver;
  readonly possessions: PlaceGlance["possessions"];
}

interface Read {
  readonly client: PostgreSqlClient;
  readonly authorization: RuntimeAuthorizationContext;
  readonly visitor: Parameters<typeof currentVisitorAnchor>[2] & {
    readonly personaId: WorldPersonaId;
  };
  /** The partition head everything is read through. */
  readonly head: bigint;
  readonly state: WorldState;
  readonly resources: InstalledWorldResources;
  readonly sight: Sight;
  /** Someone else, as visitors may know them. */
  readonly person: (personaId: string) => PublicVisitor;
}

/** A look that shows something, before the families add to it. */
export interface Look extends Read {
  readonly view: Extract<View, { ok: true }>;
  /** The looker is a guest of the world's shared space. */
  readonly guest: boolean;
  /** The looker was invited only to watch. */
  readonly watching: boolean;
  /** The clock policy the place runs by; undefined for one that has none yet. */
  readonly clockPolicy: PlaceGlance["clockPolicy"];
}

/** What a family's own read is answered from. */
export interface SightedRead extends Read {
  readonly installed: InstalledVisitorPolicy;
}

/** Families' parts of one sort go by `order`, lowest first, then by id. */
export interface Ordered {
  readonly order: number;
}

export interface LookPart extends Ordered {
  /** Its fields of this look, in their order; one that has nothing to show is left out. */
  show(look: Look): Partial<LookFields> | Promise<Partial<LookFields>>;
}

export interface MapPart extends Ordered {
  /** The map as this persona sees it, from the map the families before it left. */
  see(map: VisitorMap, sight: MapSight): VisitorMap;
}

/** What one family of visitor act adds to a look. */
export interface LookFamily<K extends keyof LookFamilies = keyof LookFamilies> {
  readonly id: K;
  readonly map?: MapPart;
  /** The things a look must be able to name wherever they are, besides those in view. */
  readonly glanced?: (standing: Standing) => readonly string[];
  readonly looks?: readonly LookPart[];
  readonly reads?: {
    readonly [Name in keyof LookReads]?: LookReads[Name] extends (...asked: infer Asked) => infer A
      ? (read: SightedRead, ...asked: Asked) => A
      : never;
  };
}
