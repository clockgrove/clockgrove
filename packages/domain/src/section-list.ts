import type {
  PolicyField,
  SectionEvent,
  SectionPolicyField,
  SectionStateField,
  SectionThingField,
  StateField,
  ThingField,
  WorldSection,
  WorldSectionId,
} from "./section.js";
import * as listed from "./sections.generated.js";
import { compareNames } from "./state-checks.js";
import type {
  CorePolicyField,
  CoreStateField,
  CoreThingField,
  WorldBehaviorPack,
  WorldBehaviorPolicy,
  WorldEntity,
  WorldState,
} from "./world.js";

// Fails to compile while a section's file exports no section of its id.
const complete: { readonly [Id in WorldSectionId as `${Id}Section`]: WorldSection<Id> } = listed;

// Fails to compile, naming the field, while no section declares a field one of them adds.
type Undeclared =
  | Exclude<keyof WorldState, CoreStateField | SectionStateField>
  | Exclude<keyof WorldEntity, CoreThingField | SectionThingField>
  | Exclude<keyof WorldBehaviorPolicy, CorePolicyField | SectionPolicyField>;
const undeclared: never[] = [] as Undeclared[];
void undeclared;

/** A section with the parts any section may have. */
interface AnySection {
  readonly id: string;
  readonly agrees?: Pick<PolicyField, "check"> & { readonly order: number };
  readonly state?: Readonly<Record<string, StateField>>;
  readonly thing?: Readonly<Record<string, ThingField>>;
  readonly policy?: Readonly<Record<string, PolicyField>>;
  readonly events?: Readonly<Record<string, SectionEvent>>;
  readonly reduce?: (...reduced: never[]) => WorldState;
}

const sections: readonly AnySection[] = Object.values(complete)
  .map((section) => section as unknown as AnySection)
  .sort((left, right) => compareNames(left.id, right.id));

type Field<Value> = readonly [key: string, field: Value];

const LAST = 1000;
/** Every section's fields of one kind, in the order they are checked. */
function fieldsOf<Value extends { readonly order?: number }>(
  fields: (section: AnySection) => Readonly<Record<string, Value>> | undefined,
): readonly Field<Value>[] {
  return Object.freeze(
    sections
      .flatMap((section) => Object.entries(fields(section) ?? {}))
      .sort(([, left], [, right]) => (left.order ?? LAST) - (right.order ?? LAST)),
  );
}

export const STATE_FIELDS = fieldsOf((section) => section.state) as readonly (readonly [
  SectionStateField,
  StateField,
])[];
export const THING_FIELDS = fieldsOf((section) => section.thing) as readonly (readonly [
  SectionThingField,
  ThingField,
])[];
export const POLICY_FIELDS = fieldsOf((section) => section.policy) as readonly (readonly [
  SectionPolicyField,
  PolicyField,
])[];

/** The checks of a policy, in order: each field it has, and those that must agree. */
export const POLICY_CHECKS: readonly ((
  policy: WorldBehaviorPolicy,
  pack: WorldBehaviorPack,
  unread: Set<string>,
) => void)[] = Object.freeze(
  [
    ...POLICY_FIELDS.map(([key, { order = LAST, check }]) => ({
      order,
      check(policy: WorldBehaviorPolicy, pack: WorldBehaviorPack, unread: Set<string>) {
        if (!Object.hasOwn(policy, key)) return;
        try {
          check(policy, pack, unread);
        } catch (error) {
          unread.add(key);
          throw error;
        }
      },
    })),
    ...sections.flatMap(({ agrees }) => (agrees ? [agrees] : [])),
  ]
    .sort((left, right) => left.order - right.order)
    .map(({ check }) => check),
);

/** The fields of a state that are private cognition, outside its physical state and its hash. */
// package-export
export const PRIVATE_STATE_FIELDS: readonly SectionStateField[] = Object.freeze(
  STATE_FIELDS.filter(([, field]) => field.private).map(([key]) => key),
);

/** Every section's event types with their declarations. */
export const SECTION_EVENTS: Readonly<Record<string, SectionEvent>> = Object.freeze(
  Object.fromEntries(sections.flatMap(({ events }) => Object.entries(events ?? {}))),
);

/** The reducer of each section's event type. */
export const SECTION_REDUCERS: ReadonlyMap<string, NonNullable<AnySection["reduce"]>> = new Map(
  sections.flatMap(({ events, reduce }) =>
    Object.keys(events ?? {}).map((type) => [type, reduce!] as const),
  ),
);

/**
 * The fields of `raw` that sections read, decoded: those it has, in the order they are checked. A
 * caller refuses the names it does not know (`decodable`) first.
 */
export function decodeFields<Fields>(
  fields: readonly (readonly [string, { decode?(input: unknown, path: string): unknown }])[],
  raw: Readonly<Record<string, unknown>>,
  path: string,
): Fields {
  return Object.fromEntries(
    fields.flatMap(([key, { decode }]) =>
      decode === undefined || raw[key] === undefined
        ? []
        : [[key, decode(raw[key], `${path}.${key}`)]],
    ),
  ) as Fields;
}

/** The names of the fields a scenario may give. */
export const decodable = (
  fields: readonly (readonly [string, { readonly decode?: unknown }])[],
): readonly string[] => fields.flatMap(([key, { decode }]) => (decode === undefined ? [] : [key]));
