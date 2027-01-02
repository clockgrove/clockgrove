import type { InstalledVisitorPolicy, RuntimeAuthorizationContext } from "@clockgrove/application";
import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { VisitorIdentity, WorldState } from "@clockgrove/domain";
import type { lookAsVisitor, VisitorMap, VisitorObserver } from "@clockgrove/kernel";
import type {
  HydratedWorldOwner,
  InstalledWorldResources,
  PlaceGlance,
  PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  visitorHeard,
} from "@clockgrove/persistence";
import type { RuntimeScope } from "../types.js";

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
  readonly premise?: string;
  readonly introductions?: readonly string[];
  readonly moves?: number;
} & {
  readonly [Field in keyof LookFields]?: LookFields[Field];
};

/** A visitor as others see them. */
export interface PublicVisitor {
  readonly id: string;
  readonly name: string;
  readonly kind: "visitor";
}

/** Where the visitor is and what they know, as the world's state says it. */
export interface Standing {
  readonly anchor: SpaceId | null;
  readonly observer: VisitorObserver;
}

/** What the pack's map becomes this persona's by. */
export interface MapSight {
  readonly possessions: Sight["possessions"];
  readonly state: WorldState;
  readonly identity: VisitorIdentity;
  readonly anchor: SpaceId | null;
  readonly senses: VisitorObserver["senses"];
  readonly brought: PlaceGlance["brought"];
}

/** What the visitor sees by: the map as it is to them, where they stand, hold and have found. */
export interface Sight extends Standing {
  readonly moves: number;
  readonly spaceDefinitions?: InstalledVisitorPolicy["spaceDefinitions"];
  readonly facts?: InstalledVisitorPolicy["facts"];
  readonly act: import("@clockgrove/domain").StandingAct | undefined;
  readonly policy: VisitorMap;
  readonly possessions: PlaceGlance["view"]["possessions"];
  /** The other visitors standing where they are. */
  readonly beside: PlaceGlance["view"]["beside"];
}

interface Read {
  readonly client: PostgreSqlClient;
  readonly authorization: RuntimeAuthorizationContext;
  readonly visitor: Parameters<typeof visitorHeard>[2] & {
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
  readonly requests?: NonNullable<
    Awaited<ReturnType<PostgreSqlWorldOwnerReader["lookSnapshot"]>>
  >["requests"];
  readonly waits?: Pick<import("../world-commands.js").PostgreSqlCommandOwner, "waited" | "reader">;
  readonly introductions?: ReadonlySet<string>;
  readonly roles?: readonly string[];
  readonly view: Extract<View, { ok: true }>;

  /** The looker was invited only to watch. */
  readonly watching: boolean;
  /** The clock policy the place runs by; undefined for one that has none yet. */
  readonly clockPolicy: PlaceGlance["clockPolicy"];
}

/** What a family's own read is answered from. */
export interface SightedRead extends Read {
  readonly hint?: NonNullable<
    Awaited<ReturnType<PostgreSqlWorldOwnerReader["lookSnapshot"]>>
  >["hint"];
  readonly roles: readonly string[];
  readonly context: TrustedExecutionContext;
  readonly scope: RuntimeScope;
  readonly stored: HydratedWorldOwner;
  readonly reader: PostgreSqlWorldOwnerReader;
  readonly installed: InstalledVisitorPolicy;
}

/** Families' parts of one sort go by `order`, lowest first, then by id. */
export interface Ordered {
  readonly order: number;
}

export interface LookPart extends Ordered {
  /** Only fields used to resolve an act before submission, from the admitted roster. */
  targets?(look: Look, people: readonly string[]): Promise<Partial<LookFields>>;
  /** This part describes the visitor's own body or choices and requires a player. */
  readonly playerOnly?: true;
  /** Additional fields of the living play surface. */
  readonly playOnly?: true;
  /** Its fields of this look, in their order; one that has nothing to show is left out. */
  show(look: Look): Partial<LookFields> | Promise<Partial<LookFields>>;
}

export interface MapPart extends Ordered {
  /** The map as this persona sees it, from the map the families before it left. */
  see(map: VisitorMap, sight: MapSight): VisitorMap;
}

/** What tells which acts a world has for one visitor. */
export interface ActsRead
  extends Pick<SightedRead, "authorization" | "installed" | "state" | "visitor" | "resources"> {
  readonly roles: readonly string[];
  /** Whether the world's time moves with play, so that a player may let it pass. */
  readonly timed: boolean;
  /** Everyone in the world who may still visit, each where they stand; read only when asked for. */
  readonly visitors: () => Promise<readonly (VisitorIdentity & { readonly spaceId: SpaceId })[]>;
}

export interface OpenAct {
  readonly kind: string;
  readonly [field: string]: string;
}

/** Acts of these kinds, for the player to fill in. */
export const actsOf = (...kinds: readonly string[]): readonly OpenAct[] =>
  kinds.map((kind) => ({ kind }));

/** What one family of visitor act adds to a look. */
export interface LookFamily<K extends keyof LookFamilies = keyof LookFamilies> {
  readonly id: K;
  readonly map?: MapPart;
  /** The things a look must be able to name wherever they are, besides those in view. */
  readonly glanced?: (standing: Standing) => readonly string[];
  readonly looks?: readonly LookPart[];
  /** Forms that need at least one visible offer, even when a quantity is still up to the player. */
  readonly sceneForms?: readonly string[];
  /**
   * The acts of this family this world has for a visitor beside those a look lists, as `play_act`
   * takes them: with the ids the world alone knows, and without what the player is to choose.
   */
  readonly acts?: (world: ActsRead) => readonly OpenAct[] | Promise<readonly OpenAct[]>;
  readonly reads?: {
    readonly [Name in keyof LookReads]?: LookReads[Name] extends (...asked: infer Asked) => infer A
      ? Asked extends [HydratedWorldOwner]
        ? { readonly at: (read: SightedRead) => A }
        : (read: SightedRead, ...asked: Asked) => A
      : never;
  };
}
