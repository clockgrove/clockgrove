import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { actionList, list, unique } from "../validation/policy-fields.js";
import { exact, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    manner: {
      entity: "unavailable" | "manner";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorEntity {
    /** A resident's plain answer to a guest who talks to it when it has no other. */
    readonly unavailable?: string;
    /** What a character takes, keeps and does when a visitor offers or asks. */
    readonly manner?: VisitorManner;
  }
}

/** What a character does of what it is asked: go, take, drop, give or use something. */
export const ASKED_ACTS = ["go", "take", "drop", "give", "use"] as const;

/** A character's own rules for what visitors offer it and ask of it. */
export interface VisitorManner {
  /** The only things it takes: entity ids, or mobility archetype ids; absent, anything. */
  readonly wants?: readonly string[];
  /** What it holds and won't part with when asked: entity or mobility archetype ids. */
  readonly keeps?: readonly string[];
  /** The acts it does when asked; absent, none. */
  readonly heeds?: readonly (typeof ASKED_ACTS)[number][];
}

// Said aloud as one line of visitor speech, which the runtime takes up to 512 characters of.
const SPOKEN_LINE_LIMIT = 500;

function spokenLine(value: unknown, path: string): string {
  const line = text(value, path, "INVALID_POLICY");
  if (line.trim() === "" || line.length > SPOKEN_LINE_LIMIT || line.includes("\u0000"))
    fail("INVALID_POLICY", path, `expected 1 to ${SPOKEN_LINE_LIMIT} characters`);
  return line;
}

function manner(value: unknown, path: string): VisitorManner {
  const raw = exact(value, [], ["wants", "keeps", "heeds"], path, "INVALID_POLICY");
  const things = (key: "wants" | "keeps") => {
    const seen = new Set<string>();
    return Object.hasOwn(raw, key)
      ? {
          [key]: list(raw[key], `${path}.${key}`).map((id, i) =>
            unique(id, `${path}.${key}[${i}]`, seen),
          ),
        }
      : {};
  };
  return {
    ...things("wants"),
    ...things("keeps"),
    ...(Object.hasOwn(raw, "heeds") && {
      heeds: actionList(raw.heeds, `${path}.heeds`, ASKED_ACTS),
    }),
  };
}

function checkManners({ policy, path, entityIds }: PolicyReading): void {
  const kinds = new Set(policy.mobility?.archetypes.map(({ id }) => id));
  policy.entities.forEach(({ manner }, i) => {
    for (const key of ["wants", "keeps"] as const)
      manner?.[key]?.forEach((id, j) => {
        if (!entityIds.has(id) && !kinds.has(id))
          fail(
            "INVALID_POLICY",
            `${path}.entities[${i}].manner.${key}[${j}]`,
            "expected a visitor entity or a mobility archetype",
          );
      });
  });
}

export const mannerDeclaration: VisitorDeclaration<"manner"> = {
  id: "manner",
  entity: {
    unavailable: { order: 90, read: spokenLine },
    manner: { order: 100, read: manner },
  },
  agrees: { order: 170, check: checkManners },
};
