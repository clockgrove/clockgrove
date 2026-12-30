import type { VisitorEntity, VisitorExit, VisitorPolicy, VisitorSpace } from "./visitor-policy.js";

/**
 * Everything a pack may declare for its visitors, by id: each file of `declarations/` adds its own
 * with `declare module` ([visitor declarations](../docs/visitor-declarations.md)). A member names
 * the fields it adds to the policy, a space, an exit and a thing, each as a union.
 */
// biome-ignore lint/suspicious/noEmptyInterface: every declaration's own file adds its member.
export interface VisitorDeclarations {}

export type VisitorDeclarationId = keyof VisitorDeclarations;

type Part<Id extends VisitorDeclarationId, Name extends string> = Id extends unknown
  ? VisitorDeclarations[Id] extends { readonly [Key in Name]: infer Value }
    ? Value
    : never
  : never;

/** A field some declaration adds to the policy, a space, an exit or a thing. */
export type DeclaredField<Name extends "policy" | "space" | "exit" | "entity"> = Part<
  VisitorDeclarationId,
  Name
>;

/** What a policy's field is read beside: the policy's fields that were read before it. */
export interface PolicyReading {
  readonly report: (code: string, path: string, message: string) => void;
  readonly path: string;
  /** Before the spaces and things are read, for an `order` below zero, it has neither. */
  readonly policy: VisitorPolicy;
  readonly spaceIds: ReadonlySet<string>;
  readonly entityIds: ReadonlySet<string>;
}
/** What a space's field is read beside: the space's own fields and those read before it. */
export interface SpaceReading {
  readonly space: VisitorSpace;
}
/** What a thing's field is read beside: its id, and its fields that were read before it. */
export interface EntityReading {
  readonly report: PolicyReading["report"];
  readonly id: string;
  readonly entity: Partial<VisitorEntity>;
}

export interface FieldReader<Value, Reading> {
  /**
   * Where the field is read among the others, 1000 unless it is given; then by the declaration's
   * id. One of the policy below zero is read before the spaces and things, and one of a thing
   * before its name.
   */
  readonly order?: number;
  /** Reads the field of a pack that has it, or refuses it by its path. */
  read(value: unknown, path: string, reading: Reading): Value;
}

type Readers<Name extends string, Keys, Of, Reading> = [Keys] extends [never]
  ? { readonly [Key in Name]?: never }
  : {
      readonly [Key in Name]: {
        readonly [Field in Keys & keyof Of]: FieldReader<NonNullable<Of[Field]>, Reading>;
      };
    };

/** A declaration as its file exports it: it does not compile while a field it adds has no reader. */
export type VisitorDeclaration<Id extends VisitorDeclarationId> = {
  readonly id: Id;
  /** Checks fields against each other, at a place among the policy's own fields. */
  readonly agrees?: { readonly order: number; check(reading: PolicyReading): void };
} & Readers<"policy", Part<Id, "policy">, VisitorPolicy, PolicyReading> &
  Readers<"space", Part<Id, "space">, VisitorSpace, SpaceReading> &
  Readers<"exit", Part<Id, "exit">, VisitorExit, undefined> &
  Readers<"entity", Part<Id, "entity">, VisitorEntity, EntityReading>;
