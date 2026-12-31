import { COMMONS_MAX_OWNERS } from "@clockgrove/domain";
import type { EntityReading, PolicyReading, VisitorDeclaration } from "../declaration.js";
import {
  checkGroup,
  fail,
  forEachEntry,
  isFaulty,
  type Report,
  readEntries,
  readTogether,
  unreadIn,
  writtenIds,
} from "../errors.js";
import { actionList, list, spokenLine, unique } from "../validation/policy-fields.js";
import { exact, nonNegativeInteger, text } from "../validation/shape.js";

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

const CODE = "INVALID_POLICY";

const HELPS = ["lift", "leg-up", "steady", "hold"] as const;

/** A character's own rules for what visitors offer it and ask of it. */
export interface VisitorManner {
  readonly declines?: { readonly help: readonly (typeof HELPS)[number][]; readonly line: string };
  /** Background before the first encounter. */
  readonly home?: string;
  readonly knew?: readonly { readonly question: string; readonly answer: string }[];
  readonly trusts?: readonly { readonly resident: string; readonly amount: number }[];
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

function manner(value: unknown, path: string, { report }: EntityReading): VisitorManner {
  const raw = exact(
    value,
    [],
    ["wants", "keeps", "heeds", "declines", "promise", "home", "knew", "trusts"],
    path,
    CODE,
    report,
  );
  const read: { -readonly [Key in keyof VisitorManner]: VisitorManner[Key] } = {};
  // What can be read is kept, so that what it refers to is checked beside the other faults.
  const field = <Key extends keyof VisitorManner>(
    key: Key,
    parse: (value: unknown, at: string) => NonNullable<VisitorManner[Key]>,
  ) => {
    if (!Object.hasOwn(raw, key)) return;
    const part = checkGroup(report, () => parse(raw[key], `${path}.${key}`));
    if (part === undefined) unreadIn(read).set(key, raw[key]);
    else read[key] = part;
  };
  field("home", (home, at) => text(home, at, CODE));
  field("knew", (knew, from) => {
    const questions = new Set<string>();
    return readEntries(report, list(knew, from), (item, i, tell) => {
      const at = `${from}[${i}]`;
      // Same memory allowance as the private character declaration.
      if (i >= 16) fail(CODE, at, "expected at most 16 answers");
      const fact = exact(item, ["question", "answer"], [], at, CODE, tell);
      const question = checkGroup(tell, () => {
        const asked = spokenLine(fact.question, at + ".question");
        unique(asked.trim().toLowerCase(), at + ".question", questions);
        return asked;
      });
      const answer = spokenLine(fact.answer, at + ".answer");
      return { question: question ?? "", answer };
    });
  });
  field("trusts", (trusts, from) => {
    const people = new Set<string>();
    return readEntries(report, list(trusts, from), (item, i, tell) => {
      const at = `${from}[${i}]`;
      const tie = exact(item, ["resident", "amount"], [], at, CODE, tell);
      const amount = checkGroup(tell, () => nonNegativeInteger(tie.amount, at + ".amount", CODE));
      if (amount !== undefined && amount > 10000)
        tell(CODE, at + ".amount", "expected at most 10000 basis points");
      return { resident: unique(tie.resident, at + ".resident", people), amount: amount ?? 0 };
    });
  });
  field("declines", readDecline);
  field("promise", (promise, at) => readPromise(promise, at, report));
  for (const key of ["wants", "keeps"] as const)
    field(key, (things, from) => {
      const seen = new Set<string>();
      return list(things, from).map((item, i) => {
        const id = checkGroup(report, () => unique(item, `${from}[${i}]`, seen));
        // Whether the list holds another thing can't be told without this one.
        if (id === undefined) unreadIn(read).set(key, things);
        return id ?? String(item);
      });
    });
  field("heeds", (heeds, at) => actionList(heeds, at, ASKED_ACTS));
  return read;
}

function readPromise(value: unknown, path: string, report: Report) {
  const raw = exact(value, ["want", "ask", "kept"], ["unfasten"], path, CODE, report);
  const line = (key: string, read: (value: unknown, at: string) => string) =>
    checkGroup(report, () => read(raw[key], `${path}.${key}`)) ?? "";
  const id = (value: unknown, at: string) => text(value, at, CODE);
  const want = line("want", id);
  const ask = line("ask", spokenLine);
  const kept = line("kept", spokenLine);
  if (ask && ask.trim() === kept.trim())
    report(CODE, path + ".kept", "expected a different line after the gift");
  const unfasten = Object.hasOwn(raw, "unfasten") && line("unfasten", id);
  return { want, ask, kept, ...(unfasten && { unfasten }) };
}

function readDecline(value: unknown, path: string) {
  return readTogether<NonNullable<VisitorManner["declines"]>>((attempt, report) => {
    const raw = exact(value, ["help", "line"], [], path, CODE, report);
    return {
      help: attempt(() => actionList(raw.help, path + ".help", HELPS)),
      line: attempt(() => spokenLine(raw.line, path + ".line")),
    };
  });
}

function checkManners({ policy, path, entityIds, spaceIds, report }: PolicyReading): void {
  const homes = new Map<string, number>();
  const mobility = unreadIn(policy).get("mobility");
  const mobilityRead = mobility === undefined;
  const kinds = mobilityRead
    ? new Set(policy.mobility?.archetypes.map(({ id }) => id))
    : writtenIds((mobility as { archetypes?: unknown } | null)?.archetypes);
  forEachEntry(policy.entities, ({ id, manner }, i) => {
    const home = manner?.home;
    if (home !== undefined) {
      const at = path + ".entities[" + i + "].manner.home";
      if (!spaceIds.has(home)) report("INVALID_POLICY", at, "expected a visitor space");
      else {
        const count = (homes.get(home) ?? 0) + 1;
        homes.set(home, count);
        if (count > COMMONS_MAX_OWNERS)
          report("INVALID_POLICY", at, `a home has at most ${COMMONS_MAX_OWNERS} residents`);
      }
    }
    forEachEntry(manner?.trusts, ({ resident }, j) => {
      if (resident === id || !entityIds.has(resident))
        report(
          "INVALID_POLICY",
          path + ".entities[" + i + "].manner.trusts[" + j + "].resident",
          "expected another resident",
        );
    });
    if (manner?.promise) {
      const { want, unfasten } = manner.promise;
      const at = path + ".entities[" + i + "].manner.promise";
      if (unfasten !== undefined) {
        const latch = policy.fastenings?.find((item) => item.id === unfasten);
        if (latch ? isFaulty(latch) : unreadIn(policy).has("fastenings")) {
          // Its own fault is told already.
        } else if (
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
      if (mobilityRead && !policy.mobility?.acceptsGifts.includes(id))
        report("INVALID_POLICY", at, "expected a resident who accepts gifts");
      if (
        want &&
        (want === id ||
          (!entityIds.has(want) && !kinds.has(want)) ||
          (manner.wants && !unreadIn(manner).has("wants") && !manner.wants.includes(want)))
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
