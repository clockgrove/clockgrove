import type {
  GameKind,
  GameReading,
  GameSubject,
  PrivateGameRules,
  SubjectName,
} from "./game/subject.js";
import * as list from "./game/subjects.js";
import { compareText, exact, isRecord } from "./validation/shape.js";
import type { VisitorPolicy } from "./visitor-policy.js";

// A subject that declares a field and is missing from the list does not compile here.
const subjects: { readonly [K in SubjectName]: GameSubject<K> } = list;
const names = (Object.keys(subjects) as SubjectName[]).sort(compareText);

interface Step {
  readonly order: number;
  readonly run: (game: GameReading) => void;
}

function steps<K extends SubjectName>(name: K): Step[] {
  const subject: GameSubject<K> = subjects[name];
  const { order = Number.POSITIVE_INFINITY, settle } = subject;
  return [
    {
      order: order === "before-fields" ? Number.NEGATIVE_INFINITY : order,
      run: (game) => game.read(name),
    },
    ...(settle
      ? [
          {
            order: settle.order,
            run: (game: GameReading) => {
              const parsed = game.read(name);
              if (parsed !== undefined) settle.check(parsed, `${game.path}.${name}`, game);
            },
          },
        ]
      : []),
  ];
}

const byOrder = names
  .flatMap(steps)
  .sort((left, right) => (left.order < right.order ? -1 : left.order > right.order ? 1 : 0));
const beforeFields = byOrder.filter((step) => step.order === Number.NEGATIVE_INFINITY);
const afterFields = byOrder.filter((step) => step.order !== Number.NEGATIVE_INFINITY);

/** Reads a pack's `game`: each subject by its own rules, in the order the subjects state. */
export function parseGame(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  entities: ReadonlySet<string>,
  sounds: ReadonlySet<string>,
  visitor: Pick<VisitorPolicy, "spaces" | "entities" | "entrySpaceId">,
): PrivateGameRules {
  const declares = (name: SubjectName) => isRecord(value) && Object.hasOwn(value, name);
  const whole = names.find((name) => subjects[name].whole && declares(name));
  const kind: GameKind = whole ?? "ordinary";
  const parsed = new Map<SubjectName, unknown>();
  const game: GameReading = {
    path,
    kind,
    spaces,
    entities,
    sounds,
    visitor,
    declares,
    read<K extends SubjectName>(name: K) {
      if (isRecord(value) && declares(name) && !parsed.has(name))
        parsed.set(name, subjects[name].parse(value[name], `${path}.${name}`, game));
      return parsed.get(name) as PrivateGameRules[K];
    },
  };
  for (const step of beforeFields) step.run(game);
  const allowed = names.filter((name) => (subjects[name].kinds ?? ["ordinary"]).includes(kind));
  exact(value, whole ? [whole] : [], allowed, path, "INVALID_POLICY");
  for (const step of afterFields) step.run(game);
  return Object.fromEntries(parsed) as PrivateGameRules;
}
