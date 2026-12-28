import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail, forEachEntry } from "../errors.js";
import { actionList, list, spokenLine, unique } from "../validation/policy-fields.js";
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

/** What a character does of what it is asked: `teach` is to teach the asker, `lift` to lift with them. */
export const ASKED_ACTS = [
  "go",
  "take",
  "drop",
  "give",
  "use",
  "light",
  "extinguish",
  "teach",
  "lift",
  "leg-up",
  "steady",
  "hold",
] as const;

const HELPS = ["lift", "leg-up", "steady", "hold"] as const;

/** A character's own rules for what visitors offer it and ask of it. */
export interface VisitorManner {
  readonly declines?: { readonly help: readonly (typeof HELPS)[number][]; readonly line: string };
  /** What the resident asks for and says when they first receive it. */
  readonly promise?: {
    readonly want: string;
    readonly ask: string;
    readonly kept: string;
    readonly unfasten?: string;
  };
  /** The only things it takes: entity ids, or mobility archetype ids; absent, anything. */
  readonly wants?: readonly string[];
  /** What it holds and won't part with when asked: entity or mobility archetype ids. */
  readonly keeps?: readonly string[];
  /** The acts it does when asked; absent, none. */
  readonly heeds?: readonly (typeof ASKED_ACTS)[number][];
}

function manner(value: unknown, path: string): VisitorManner {
  const raw = exact(
    value,
    [],
    ["wants", "keeps", "heeds", "declines", "promise"],
    path,
    "INVALID_POLICY",
  );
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
    ...(Object.hasOwn(raw, "declines") && {
      declines: readDecline(raw.declines, path + ".declines"),
    }),
    ...(Object.hasOwn(raw, "promise") && { promise: readPromise(raw.promise, path + ".promise") }),
    ...things("wants"),
    ...things("keeps"),
    ...(Object.hasOwn(raw, "heeds") && {
      heeds: actionList(raw.heeds, `${path}.heeds`, ASKED_ACTS),
    }),
  };
}

function readPromise(value: unknown, path: string) {
  const raw = exact(value, ["want", "ask", "kept"], ["unfasten"], path, "INVALID_POLICY");
  const want = text(raw.want, path + ".want", "INVALID_POLICY");
  const ask = spokenLine(raw.ask, path + ".ask");
  const kept = spokenLine(raw.kept, path + ".kept");
  if (ask.trim() === kept.trim())
    fail("INVALID_POLICY", path + ".kept", "expected a different line after the gift");
  return {
    want,
    ask,
    kept,
    ...(Object.hasOwn(raw, "unfasten") && {
      unfasten: text(raw.unfasten, path + ".unfasten", "INVALID_POLICY"),
    }),
  };
}

function readDecline(value: unknown, path: string) {
  const raw = exact(value, ["help", "line"], [], path, "INVALID_POLICY");
  return {
    help: actionList(raw.help, path + ".help", HELPS),
    line: spokenLine(raw.line, path + ".line"),
  };
}

function checkManners({ policy, path, entityIds, report }: PolicyReading): void {
  const kinds = new Set(policy.mobility?.archetypes.map(({ id }) => id));
  forEachEntry(policy.entities, ({ id, manner }, i) => {
    if (manner?.promise) {
      const { want, unfasten } = manner.promise;
      const at = path + ".entities[" + i + "].manner.promise";
      if (unfasten !== undefined) {
        const latch = policy.fastenings?.find((item) => item.id === unfasten);
        if (
          !latch ||
          !("exit" in latch.on) ||
          latch.keyId !== undefined ||
          latch.word !== undefined
        )
          report(
            "INVALID_POLICY",
            at + ".unfasten",
            "expected an exit fastening that opens by hand",
          );
      }
      if (!policy.mobility?.acceptsGifts.includes(id))
        report("INVALID_POLICY", at, "expected a resident who accepts gifts");
      if (
        want === id ||
        (!entityIds.has(want) && !kinds.has(want)) ||
        (manner.wants && !manner.wants.includes(want))
      )
        report("INVALID_POLICY", at + ".want", "expected an accepted thing or mobility archetype");
    }
    for (const key of ["wants", "keeps"] as const)
      manner?.[key]?.forEach((id, j) => {
        if (!entityIds.has(id) && !kinds.has(id))
          report(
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
  // A promised deed names a fastening, read at the default field order (1000).
  agrees: { order: 1001, check: checkManners },
};
