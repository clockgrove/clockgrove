import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { list, spokenLine } from "../validation/policy-fields.js";
import { exact, isRecord, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    time: {
      policy: "workActs" | "actLengths" | "rousing" | "steppedOutBody";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /**
     * How long kinds of act take where time moves with play, in milliseconds of world time, instead of
     * the engine's own lengths; 0 takes no time. Talk, orders, sounds, showing, passing a piece held
     * unseen, looking closely and taking an act back never take any.
     */
    readonly actLengths?: Readonly<Record<string, number>>;
    /** Timed kinds a joined player may repeat as standing work. */
    readonly workActs?: readonly string[];
    /** How a body behaves while its player steps out. Defaults to live. */
    readonly steppedOutBody?: "live" | "out" | "follow";
    /** What ends a wait early where time moves with play. */
    readonly rousing?: readonly RousingEvent[];
  }
}

/** A world event that rouses someone who waits, and what they are told of it. */
export interface RousingEvent {
  readonly event: string;
  readonly text: string;
  /** Fields of the event's payload, each with the value it must have; absent, any such event. */
  readonly when?: Readonly<Record<string, string | number | boolean>>;
}

/** Decision (issue 2166): no act takes longer than the longest wait, a day. */
const LONGEST_ACT_MS = 86_400_000;
/** Decision (issue 2166): each step of a wait reads the whole list, so a pack marks at most 64. */
const ROUSING_LIMIT = 64;

function actLengths(value: unknown, path: string): Readonly<Record<string, number>> {
  if (!isRecord(value)) return fail("INVALID_POLICY", path, "expected an object of act lengths");
  return Object.fromEntries(
    Object.entries(value).map(([kind, length]) => {
      if (
        typeof length !== "number" ||
        !Number.isInteger(length) ||
        length < 0 ||
        length > LONGEST_ACT_MS
      )
        fail(
          "INVALID_POLICY",
          `${path}.${kind}`,
          `expected an integer from 0 to ${LONGEST_ACT_MS}`,
        );
      return [kind, length as number];
    }),
  );
}

function rousing(value: unknown, path: string): readonly RousingEvent[] {
  const marks = list(value, path);
  if (marks.length > ROUSING_LIMIT)
    fail("INVALID_POLICY", path, `expected at most ${ROUSING_LIMIT} rousing events`);
  return marks.map((raw, i) => {
    const at = `${path}[${i}]`;
    const mark = exact(raw, ["event", "text"], ["when"], at, "INVALID_POLICY");
    const event = text(mark.event, `${at}.event`, "INVALID_POLICY");
    const told = spokenLine(mark.text, `${at}.text`);
    if (!Object.hasOwn(mark, "when")) return { event, text: told };
    if (!isRecord(mark.when))
      return fail("INVALID_POLICY", `${at}.when`, "expected an object of payload fields");
    const when = Object.entries(mark.when).map(([field, held]) => {
      if (typeof held !== "string" && typeof held !== "number" && typeof held !== "boolean")
        fail("INVALID_POLICY", `${at}.when.${field}`, "expected a text, a number or a boolean");
      return [field, held as string | number | boolean] as const;
    });
    return { event, text: told, when: Object.fromEntries(when) };
  });
}

export const timeDeclaration: VisitorDeclaration<"time"> = {
  id: "time",
  policy: {
    workActs: {
      order: 55,
      read(value, path) {
        return list(value, path).map((kind, index) =>
          text(kind, `${path}[${index}]`, "INVALID_POLICY"),
        );
      },
    },
    actLengths: { order: 52, read: actLengths },
    steppedOutBody: {
      order: 53,
      read(value, path) {
        if (value === "live" || value === "out" || value === "follow") return value;
        return fail("INVALID_POLICY", path, "expected live, out or follow");
      },
    },
    rousing: { order: 54, read: rousing },
  },
};
