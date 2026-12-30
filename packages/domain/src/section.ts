import type { WorldFeedCategory } from "@clockgrove/contracts";
import type { WorldEventDeclaration } from "./events/declaration.js";
import type { Elsewhere } from "./lifecycle/lifecycle.js";
import type {
  WorldBehaviorPack,
  WorldBehaviorPolicy,
  WorldEntity,
  WorldEventScope,
  WorldState,
} from "./world.js";

/**
 * Every section of a world, by id: each file of `sections/` adds its own with `declare module`
 * ([sections](../docs/sections.md)). A member names what the section adds, each as a union:
 * `state`, `thing` and `policy` its fields, `events` its events, and `command` the fields of the
 * state that a command reads before it loads its place.
 */
// biome-ignore lint/suspicious/noEmptyInterface: every section's own file adds its member.
export interface WorldSections {}

export type WorldSectionId = keyof WorldSections;

type Part<Id extends WorldSectionId, Name extends string> = Id extends unknown
  ? WorldSections[Id] extends { readonly [Key in Name]: infer Value }
    ? Value
    : never
  : never;

export type SectionStateField = Part<WorldSectionId, "state"> & keyof WorldState;
export type SectionThingField = Part<WorldSectionId, "thing"> & keyof WorldEntity;
export type SectionPolicyField = Part<WorldSectionId, "policy"> & keyof WorldBehaviorPolicy;

/** The events of one section, or of every one. */
export type SectionEventData<Id extends WorldSectionId = WorldSectionId> = Part<Id, "events">;

/** What a command reads of the state before it loads its place. */
// package-export
export type CommandWorld = Pick<
  WorldState,
  "simulationTime" | (Part<WorldSectionId, "command"> & keyof WorldState)
>;

/** Where a check stands among the others, 1000 unless it is given; then by the section's id. */
interface Ordered {
  readonly order?: number;
}

export interface StateField<Key extends keyof WorldState = keyof WorldState> extends Ordered {
  /** Checks the field of a state that has it. */
  check(state: WorldState): void;
  /**
   * Checks what a change made of the field, `before` being checked already. Without it, a state
   * whose field changed is checked whole.
   */
  change?(before: WorldState, next: WorldState): void;
  /** The last of its records to end takes the field with it. */
  readonly ends?: true;
  /** An actor's private cognition, which the physical state and its hash leave out. */
  readonly private?: true;
  /** Reads the field from a scenario's initial state, which may not have a field without this. */
  decode?(input: unknown, path: string): NonNullable<WorldState[Key]>;
}

export interface ThingField<Key extends keyof WorldEntity = keyof WorldEntity> extends Ordered {
  /** Checks the field of a thing that has it. */
  check(thing: WorldEntity): void;
  /** Whether a thing that became another type keeps the field; without this, it never does. */
  kept?(next: WorldEntity): boolean;
  /** Reads the field from a scenario's thing, which may not have a field without this. */
  decode?(input: unknown, path: string): NonNullable<WorldEntity[Key]>;
}

export interface PolicyField<Key extends keyof WorldBehaviorPolicy = keyof WorldBehaviorPolicy>
  extends Ordered {
  /** Checks the field of a policy that has it. */
  check(
    policy: WorldBehaviorPolicy,
    pack: WorldBehaviorPack,
    /** The fields refused already, on which nothing that depends on them is blamed. */
    unread: ReadonlySet<string>,
  ): void;
  /** Reads the field from a scenario's policy, which may not have a field without this. */
  decode?(input: unknown, path: string): NonNullable<WorldBehaviorPolicy[Key]>;
}

/** An event type of a section: its declaration, and its feed category unless it has none. */
export type SectionEvent = Omit<WorldEventDeclaration, "type"> & {
  readonly feed?: WorldFeedCategory;
};

/** One of a section's events, as its reducer is given it. */
export type ReducedEvent<Id extends WorldSectionId> = WorldEventScope &
  Readonly<{ schemaVersion: 1 }> &
  SectionEventData<Id>;

/**
 * The state after one of the section's events. `advanced` is `state` with the event's revision and
 * time; what is returned is checked by the caller.
 */
export type SectionReducer<Id extends WorldSectionId> = (
  state: WorldState,
  event: ReducedEvent<Id>,
  advanced: WorldState,
  elsewhere: Elsewhere,
) => WorldState;

type Declares<Name extends string, Keys, Value> = [Keys] extends [never]
  ? { readonly [Key in Name]?: never }
  : { readonly [Key in Name]: Value };

/** A section as its file exports it: it does not compile while a field or event it adds is left out. */
// package-export
export type WorldSection<Id extends WorldSectionId> = {
  readonly id: Id;
  /** Checks fields of the policy against each other, at a place among their own checks. */
  readonly agrees?: Required<Ordered> & Pick<PolicyField, "check">;
} & Declares<
  "state",
  Part<Id, "state">,
  { readonly [Key in Part<Id, "state"> & keyof WorldState]: StateField<Key> }
> &
  Declares<
    "thing",
    Part<Id, "thing">,
    { readonly [Key in Part<Id, "thing"> & keyof WorldEntity]: ThingField<Key> }
  > &
  Declares<
    "policy",
    Part<Id, "policy">,
    { readonly [Key in Part<Id, "policy"> & keyof WorldBehaviorPolicy]: PolicyField<Key> }
  > &
  Declares<
    "events",
    Part<Id, "events">,
    { readonly [Type in SectionEventType<Id>]: SectionEvent }
  > &
  Declares<"reduce", Part<Id, "events">, SectionReducer<Id>>;

type SectionEventType<Id extends WorldSectionId> =
  SectionEventData<Id> extends infer Data
    ? Data extends { readonly type: infer Type extends string }
      ? Type
      : never
    : never;
