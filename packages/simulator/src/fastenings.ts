import type { Fastening, PlainFactRecord } from "@clockgrove/world-pack-sdk";
import { returnExit } from "@clockgrove/world-pack-sdk";

/**
 * The one rule of fastenings, for every game that has them: what opens one, the force a body
 * brings against it, what a thing set against a door holds, and what a visitor is told.
 */

export type FasteningCondition = "fastened" | "open" | "broken";

/** A thing set against a door: it lies loose at `spaceId`, against that place's `exit`. */
export interface Brace {
  readonly objectId: string;
  readonly spaceId: string;
  readonly exit: string;
}

type Spaces = readonly {
  readonly id: string;
  readonly exits: readonly {
    readonly name: string;
    readonly to: string;
    readonly reverse?: string;
  }[];
}[];

/** How a visitor gets a fastening open without breaking it. */
export type Opener = "key" | "word" | "hand";

/**
 * A body's push in kilogram-force, by its `strength` fact (decision: a weak body half an ordinary
 * one's, a strong one twice; an ordinary adult leans about 40 kg into a door).
 */
export const STRENGTH_PUSH = { weak: 20, ordinary: 40, strong: 80 } as const;
/** How many tenths of a braced thing's weight the ground turns into hold, by the place's `grip`. */
export const GRIP_HOLD = { slick: 2, loose: 5, firm: 8 } as const;
/** How many passages away a forcing is still heard (decision: a room and the one beyond it). */
export const FORCING_RANGE = 2;

/** The fastening on `exit` of `spaceId`, from either side of the door, or on a thing. */
export function fasteningOn(
  fastenings: readonly Fastening[] | undefined,
  spaces: Spaces,
  at: { readonly spaceId: string; readonly exit: string } | { readonly entityId: string },
): Fastening | undefined {
  return fastenings?.find(({ on }) => {
    if ("entityId" in at) return "entityId" in on && on.entityId === at.entityId;
    if ("entityId" in on) return false;
    if (on.spaceId === at.spaceId && on.exit === at.exit) return true;
    const to = spaces.find((s) => s.id === on.spaceId)?.exits.find((e) => e.name === on.exit)?.to;
    return to === at.spaceId && returnExit(spaces, on.spaceId, on.exit) === at.exit;
  });
}

/** The key holder test and the word spoken, and whether the visitor stands on its inside. */
export interface OpeningTry {
  readonly carries: (id: string) => boolean;
  readonly word?: string;
  readonly inside: boolean;
}

const sameWord = (left: string, right: string) =>
  left.trim().replace(/\s+/g, " ").toLowerCase() ===
  right.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * What opens `fastening` for this try, or undefined: its key when carried, its word when spoken,
 * or a hand from its inside when it has neither. A sealed fastening opens only to its key.
 */
export function opener(fastening: Fastening, attempt: OpeningTry): Opener | undefined {
  if (fastening.keyId !== undefined && attempt.carries(fastening.keyId)) return "key";
  if (fastening.sealed) return undefined;
  if (fastening.word !== undefined && attempt.word !== undefined)
    return sameWord(fastening.word, attempt.word) ? "word" : undefined;
  if (fastening.keyId === undefined && fastening.word === undefined && attempt.inside)
    return "hand";
  return undefined;
}

/** The fastening a cave's key guard is: a lock sealed to its key, that nothing breaks. */
export function sealedLock(id: string, keyId: string): Fastening {
  return {
    id,
    kind: "lock",
    on: { entityId: id },
    keyId,
    withstands: Number.MAX_SAFE_INTEGER,
    fastened: true,
    sealed: true,
  };
}

function factOf(facts: readonly PlainFactRecord[] | undefined, subject: string, fact: string) {
  return facts?.find(
    (record) => record.subject === subject && record.fact === fact && record.value !== undefined,
  )?.value;
}

/** A body's push: its strength's, doubled with a prying tool in hand. */
export function push(facts: readonly PlainFactRecord[] | undefined, prying: boolean) {
  const strength = factOf(facts, "visitor", "strength");
  const base =
    strength === "weak" || strength === "strong" ? STRENGTH_PUSH[strength] : STRENGTH_PUSH.ordinary;
  return prying ? base * 2 : base;
}

/**
 * What the things set against a door hold together, in kilogram-force: each one's mass in
 * kilograms times its ground's grip, summed in whole gram-tenths before the one division, so
 * shares that round down apart never fall short together.
 */
export function braceHold(
  facts: readonly PlainFactRecord[] | undefined,
  braces: readonly Pick<Brace, "objectId" | "spaceId">[],
) {
  let tenths = 0;
  for (const { objectId, spaceId } of braces) {
    const mass = factOf(facts, objectId, "mass");
    if (typeof mass !== "number") continue;
    const grip = factOf(facts, spaceId, "grip");
    tenths += mass * (grip === "slick" || grip === "loose" ? GRIP_HOLD[grip] : GRIP_HOLD.firm);
  }
  return tenths / 10_000;
}

const HOLDERS: Record<Fastening["kind"], string> = {
  lock: "a lock",
  latch: "a latch",
  bar: "a bar",
  wedge: "a wedge",
  chain: "a chain",
  nail: "nails",
};

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a visitor is told of a fastening they can see: what it is and whether it holds. */
export function conditionWords(
  fastening: Fastening,
  condition: FasteningCondition,
  subject: string,
  to?: string,
) {
  const holder = HOLDERS[fastening.kind];
  if (condition === "broken")
    return fastening.kind === "nail"
      ? `The nails that held ${subject} are torn out.`
      : `${capitalized(holder.replace(/^a /, "the "))} on ${subject} is broken.`;
  if (condition === "open")
    return `${capitalized(holder.replace(/^a /, "the "))} on ${subject} is open.`;
  return to === undefined
    ? `${capitalized(holder)} ${holder === "nails" ? "hold" : "holds"} ${subject} shut.`
    : `${capitalized(holder)} ${holder === "nails" ? "hold" : "holds"} ${subject} to ${to}.`;
}

/** What the visitor senses of it: by sight in the light, else by touch, else nothing. */
export type Sensing = "sight" | "touch" | undefined;

/**
 * How the visitor's body senses a fastening: by sight in the light, else by touch, each only when
 * the body's `senses` fact (all senses when absent) has it; nothing when it has neither.
 */
export function sensing(facts: readonly PlainFactRecord[] | undefined, lit: boolean): Sensing {
  const own = factOf(facts, "visitor", "senses");
  const has = (sense: string) => !Array.isArray(own) || own.includes(sense);
  if (lit && has("sight")) return "sight";
  return has("touch") ? "touch" : undefined;
}

/**
 * Why `subject` will not give, in words, and one way past the visitor could sense: its keyhole,
 * a key they hold, a word it waits for, a side it opens from, or how it takes a push.
 */
export function refusalWords(input: {
  readonly fastening?: Fastening;
  readonly fastened: boolean;
  readonly subject: string;
  readonly to?: string;
  /** What the visitor knows of each thing set against it: by name on their side, else unseen. */
  readonly braces: readonly { readonly name?: string }[];
  readonly attempt: OpeningTry;
  /** The name of the visitor's own key, when they hold it. */
  readonly keyName?: string;
  readonly sensing: Sensing;
  readonly push: number;
  readonly holds: number;
}): string {
  const { fastening, subject, sensing } = input;
  const said: string[] = [];
  if (fastening && input.fastened) {
    const holder = HOLDERS[fastening.kind];
    const verb = holder === "nails" ? "hold" : "holds";
    said.push(
      input.to === undefined
        ? `${capitalized(subject)} will not give: ${holder} ${verb} it.`
        : `${capitalized(subject)} will not come away: ${holder} ${verb} it to ${input.to}.`,
    );
  } else said.push(`${capitalized(subject)} will not give.`);
  for (const brace of input.braces)
    said.push(
      brace.name === undefined
        ? "Something set against the far side holds it shut."
        : `${capitalized(brace.name)} is set against it; take it away first.`,
    );
  if (!sensing) return said.join(" ");
  const feel = sensing === "sight" ? "You see" : "You feel";
  if (fastening && input.fastened) {
    if (fastening.keyId !== undefined)
      said.push(
        input.keyName !== undefined
          ? `${capitalized(input.keyName)} might fit it.`
          : `${feel} a keyhole.`,
      );
    if (fastening.sealed) {
      said.push("Nothing but its own key will open it.");
      return said.join(" ");
    }
    if (fastening.word !== undefined)
      said.push(
        sensing === "sight"
          ? "Letters are cut around it, as if it waits for a word."
          : "You feel letters cut around it, as if it waits for a word.",
      );
    if (fastening.keyId === undefined && fastening.word === undefined)
      said.push(
        input.attempt.inside
          ? "It opens by hand from this side."
          : "It is fastened from the other side.",
      );
  }
  if (input.braces.some((brace) => brace.name !== undefined)) return said.join(" ");
  said.push(
    input.push > input.holds
      ? "It gives a little when you lean on it; force might break it."
      : "It does not give at all when you lean on it.",
  );
  return said.join(" ");
}

/**
 * The first exit from `listener` toward `source` on a shortest route, and the distance, when the
 * forcing at `source` reaches them; undefined when it is too far away.
 */
export function forcingHeard(
  spaces: Spaces,
  source: string,
  listener: string,
): { readonly distance: number; readonly exit?: string } | undefined {
  if (source === listener) return { distance: 0 };
  // Breadth first from the listener, remembering the first exit taken.
  const first = new Map<string, { exit: string; distance: number }>();
  let frontier = [listener];
  const seen = new Set([listener]);
  for (let distance = 1; distance <= FORCING_RANGE; distance++) {
    const next: string[] = [];
    for (const at of frontier) {
      for (const exit of spaces.find((space) => space.id === at)?.exits ?? []) {
        if (seen.has(exit.to)) continue;
        seen.add(exit.to);
        const via = at === listener ? exit.name : first.get(at)!.exit;
        first.set(exit.to, { exit: via, distance });
        next.push(exit.to);
      }
    }
    const found = first.get(source);
    if (found) return found;
    frontier = next;
  }
  return undefined;
}

/** What a listener hears of a forcing `heard` away: louder close, fainter one room further. */
export function forcingWords(heard: { readonly distance: number; readonly exit?: string }) {
  if (heard.distance === 0) return "Something crashes open right here.";
  const way = heard.exit === undefined ? "" : ` from the way ${heard.exit}`;
  return heard.distance === 1 ? `A crash comes${way}.` : `A distant crash comes${way}.`;
}

/** A character's memory of a forcing it heard from elsewhere. */
export function forcingMemory(heard: { readonly distance: number; readonly exit?: string }) {
  const way = heard.exit === undefined ? "" : ` from the way ${heard.exit}`;
  return `I heard a ${heard.distance > 1 ? "distant " : ""}crash${way}.`;
}
