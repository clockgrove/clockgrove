import type {
  ContainmentCommandType,
  ContainmentPayload,
  WorldBehaviorPolicy,
  WorldEntity,
  WorldState,
} from "@clockgrove/domain";
import type { RegistrationResult } from "../execute/refusal.js";
import type { Scope } from "../scopes.js";
import type { WorldCheckRegistry, WorldInvariantSubject, WorldPrecondition } from "./checks.js";
import type { WorldContext, WorldKernelInput } from "./input.js";
import type { physicalEmitter } from "./results.js";

/** One run of a containment command: its input, and what its rule emits by. */
export interface ActRun {
  readonly context: WorldContext;
  readonly state: WorldState;
  readonly input: WorldKernelInput;
  readonly type: ContainmentCommandType;
  readonly payload: ContainmentPayload;
  readonly emit: ReturnType<typeof physicalEmitter>;
  readonly find: (id: string) => WorldEntity;
  /** Moves in and out whoever a shelter covers or uncovers when the state becomes `after`. */
  readonly reconcile: (after: WorldState, shelterId: string, placed?: boolean) => void;
}

/** One containment command. */
export interface WorldAct {
  /** What it reads, for its registration. */
  readonly scope: Scope;
  /** The events it may journal. */
  readonly emits: readonly string[];
  /** The version of the check that it journals no others, where that is not 1. */
  readonly emitsVersion?: number;
  readonly run: (act: ActRun) => void;
  /** It may take what an actor's selected action needs, and so brings that actor's decision forward. */
  readonly bringsDecisionsForward?: true;
  /** The event of it that changes how long its object has been in a region. */
  readonly dwellEvent?: "object.retired" | "object.settled";
}

export interface ActCheckRegistries {
  readonly preconditions: WorldCheckRegistry<WorldPrecondition>;
  readonly invariants: WorldCheckRegistry<WorldInvariantSubject>;
  /** Registers version 1 of a precondition on every containment command, or on `commands`. */
  readonly registerPre: (
    name: string,
    check: (context: WorldPrecondition) => string | undefined,
    commands?: readonly string[],
  ) => RegistrationResult;
}

/** One part of the containment commands: what one subject, or one visitor family, gives them. */
export interface WorldActs {
  /** The path its own rules refuse an actor's command at; undefined when they allow it. */
  readonly refuses?: (
    state: WorldState,
    policy: WorldBehaviorPolicy,
    type: string,
    payload: unknown,
    actorId: string,
  ) => string | undefined;
  readonly acts: Readonly<Partial<Record<ContainmentCommandType, WorldAct>>>;
  readonly checks: readonly {
    /** Its place among the checks of every part, where no two share a number. */
    readonly order: number;
    readonly register: (
      registries: ActCheckRegistries,
    ) => RegistrationResult | readonly RegistrationResult[];
  }[];
}
