import type { SpaceId } from "@clockgrove/contracts";
import type { VisitorIdentity, WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import type { VisitorMap, VisitorSenses } from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import type { VisitorPlace } from "../visitor/family.js";
import type { WorldPerceptionPolicy } from "../world-perception.js";
import type { LockedPartitionState } from "./types.js";
import type { Visit } from "./visit.js";

/**
 * Default-export one rule per file in checks/, reads/ or policies/. Each may name
 * peers in its directory with one line per constraint, e.g. "// visit-after: moved"
 * or "// visit-before: invitations". Otherwise ready files run in filename order.
 */
export type VisitCheck = (input: {
  readonly visit: Visit;
  readonly request: JournalExecuteRequest;
  readonly timed: { readonly type: string; readonly payload: unknown };
  readonly workTurn: bigint | undefined;
  /** When the last of the player's acts still waiting ahead of this one ends (`InLine`). */
  readonly behind: bigint | undefined;
  readonly standing: boolean;
  readonly locked: LockedPartitionState;
  readonly state: WorldState;
}) => { readonly code: string; readonly reason: string } | undefined;

/** Extend a scoped family read. Receivers include the holders whose possessions it needs. */
export type VisitRead = (
  input: VisitorPlace & {
    readonly locked: LockedPartitionState;
    readonly perceiver: WorldPerceptionPolicy | undefined;
    readonly stops: boolean;
  },
  place: VisitSeeds,
) => void;

/** Working sets for one scoped act. */
export interface VisitSeeds {
  readonly receivers: Set<string>;
  readonly named: Set<string>;
  readonly referenced: Set<string>;
  readonly spaces: string[];
  readonly things: string[];
  readonly personas: string[];
  timed?: true;
  flames?: true;
}

/** Transform the preceding policy for the space where the act was decided. */
export type VisitPolicy = (
  policy: VisitorMap,
  input: {
    readonly behavior: WorldBehaviorPolicy;
    readonly state: WorldState;
    readonly senses: VisitorSenses;
    readonly spaceId: SpaceId;
    readonly shared: boolean;
    readonly actor: VisitorIdentity;
  },
) => VisitorMap;
