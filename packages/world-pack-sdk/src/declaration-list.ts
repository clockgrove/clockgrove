import type {
  DeclaredField,
  EntityReading,
  FieldReader,
  PolicyReading,
  SpaceReading,
  VisitorDeclaration,
  VisitorDeclarationId,
} from "./declaration.js";
import * as listed from "./declarations.generated.js";
import { checkGroup, type Report, unreadIn } from "./errors.js";
import { compareText, type Rec } from "./validation/shape.js";
import type {
  CoreEntityField,
  CoreExitField,
  CorePolicyField,
  CoreSpaceField,
  VisitorEntity,
  VisitorExit,
  VisitorPolicy,
  VisitorSpace,
} from "./visitor-policy.js";

// Fails to compile while a declaration's file exports none of its id.
const complete: {
  readonly [Id in VisitorDeclarationId as `${Id}Declaration`]: VisitorDeclaration<Id>;
} = listed;

// Fails to compile, naming the field, while no declaration reads a field one of them adds.
type Undeclared =
  | Exclude<keyof VisitorPolicy, CorePolicyField | DeclaredField<"policy">>
  | Exclude<keyof VisitorSpace, CoreSpaceField | DeclaredField<"space">>
  | Exclude<keyof VisitorExit, CoreExitField | DeclaredField<"exit">>
  | Exclude<keyof VisitorEntity, CoreEntityField | DeclaredField<"entity">>;
const undeclared: never[] = [] as Undeclared[];
void undeclared;

type Reader<Reading> = FieldReader<unknown, Reading>;
interface AnyDeclaration {
  readonly id: string;
  readonly agrees?: { readonly order: number; check(reading: PolicyReading): void };
  readonly policy?: Readonly<Record<string, Reader<PolicyReading>>>;
  readonly space?: Readonly<Record<string, Reader<SpaceReading>>>;
  readonly exit?: Readonly<Record<string, Reader<undefined>>>;
  readonly entity?: Readonly<Record<string, Reader<EntityReading>>>;
}

const declarations = (Object.values(complete) as readonly unknown[] as readonly AnyDeclaration[])
  .slice()
  .sort((left, right) => compareText(left.id, right.id));

const LAST = 1000;
/** The optional fields of one kind of record, in the order they are read. */
function fieldsOf<Reading>(
  fields: (declaration: AnyDeclaration) => Readonly<Record<string, Reader<Reading>>> | undefined,
) {
  const readers = declarations
    .flatMap((declaration) => Object.entries(fields(declaration) ?? {}))
    .map(([key, field]) => ({ key, field, order: field.order ?? LAST }))
    .sort((left, right) => left.order - right.order);
  return {
    readers,
    keys: readers.map(({ key }) => key) as readonly string[],
    /** Adds to `into` the fields `raw` has: those with an order below zero, or the rest. */
    read(
      raw: Rec,
      path: string,
      into: object,
      reading: Reading,
      report: Report,
      early = false,
    ): void {
      for (const { key, field, order } of readers)
        if (order < 0 === early && Object.hasOwn(raw, key))
          if (
            !checkGroup(report, () =>
              Object.assign(into, { [key]: field.read(raw[key], `${path}.${key}`, reading) }),
            )
          )
            unreadIn(into).set(key, raw[key]);
    },
  };
}

export const SPACE_FIELDS = fieldsOf(({ space }) => space);
export const EXIT_FIELDS = fieldsOf(({ exit }) => exit);
export const ENTITY_FIELDS = fieldsOf(({ entity }) => entity);
const policyFields = fieldsOf(({ policy }) => policy);
export const POLICY_KEYS = policyFields.keys;

/** The policy's fields and what must agree among them, in one order. */
const steps = [
  ...policyFields.readers.map(({ key, field, order }) => ({
    order,
    take(raw: Rec, reading: PolicyReading) {
      if (!Object.hasOwn(raw, key)) return;
      unreadIn(reading.policy).set(key, raw[key]);
      Object.assign(reading.policy, {
        [key]: field.read(raw[key], `${reading.path}.${key}`, reading),
      });
      unreadIn(reading.policy).delete(key);
    },
  })),
  ...declarations.flatMap(({ agrees }) =>
    agrees
      ? [{ order: agrees.order, take: (_: Rec, reading: PolicyReading) => agrees.check(reading) }]
      : [],
  ),
].sort((left, right) => left.order - right.order);

/**
 * Reads the policy's declared fields into `reading.policy`, and checks them against each other, in
 * order: `early` those before the spaces and things are read, then the rest.
 */
export function readPolicyFields(raw: Rec, reading: PolicyReading, early: boolean): void {
  for (const { order, take } of steps)
    if (order < 0 === early) checkGroup(reading.report, () => take(raw, reading));
}
