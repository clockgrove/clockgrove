import { gameActFields } from "@clockgrove/domain";
import type { VisitorMap } from "./map.js";
import { visitorFamilies } from "./registered.js";

const defaults = new Map<string, number>();
for (const { id, lengths } of visitorFamilies())
  for (const [kind, length] of Object.entries(lengths)) {
    if (defaults.has(kind)) throw new TypeError(`${id} gives ${kind} a second length`);
    defaults.set(kind, length);
  }

/** Every kind of visitor act that has a length. */
// package-export
export const VISITOR_ACT_KINDS: readonly string[] = Object.freeze([...defaults.keys()].sort());

/** Talk, sending a character on an errand and what is said of it, answering one thing with another, sounds, showing, passing or playing a piece held unseen, looking closely, a game's acts and taking an act back, which take no time in any world. */
const TIMELESS: ReadonlySet<string> = new Set([
  "answer",
  "ask",
  "detain",
  "draw-card",
  "emote",
  "examine",
  ...Object.keys(gameActFields),
  "game-agree",
  "game-give-up",
  "game-invite",
  "game-join",
  "game-start",
  "hear",
  "lay",
  "listen",
  "order",
  "pass",
  "play-piece",
  "question",
  "reply",
  "say",
  "show",
  "sound",
  "touch",
  "undo",
  "undo-agree",
  "undo-decline",
  "whisper",
]);

/** The kinds whose length a pack may change. */
// package-export
export const TIMED_ACT_KINDS: readonly string[] = Object.freeze(
  VISITOR_ACT_KINDS.filter((kind) => !TIMELESS.has(kind)),
);

/** How long an act of this kind takes in the world, in milliseconds of its time. */
// package-export
export function visitorActLength(policy: Pick<VisitorMap, "actLengths">, kind: string): number {
  const own = TIMELESS.has(kind) ? undefined : policy.actLengths?.[kind];
  const length = own ?? defaults.get(kind);
  if (length === undefined) throw new TypeError(`no length for the visitor act ${kind}`);
  return length;
}
