import { wayHelpDenial } from "../together.js";
import { isAsh } from "./ash.js";
// package-export: *

import {
  type Fastening,
  findEntity,
  returnExit,
  type PassageMap as Spaces,
  solidEnd,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import type { CarryingFact, CarryingMap } from "./loads.js";
import type { VisitorMap } from "./map.js";
import { otherBuild } from "./player-profile.js";
import type { MobilityState } from "./possessions.js";
import { spanCapacity } from "./spans.js";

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

export interface Bar {
  readonly objectId: string;
  readonly targetId: string;
  readonly spaceId: string;
}

/** Both a drop and a loose placement record the same hold. */
export function afterBar(state: WorldState, bar: Bar): WorldState {
  const facts = state.fastenings ?? { latches: {}, braces: [] };
  return { ...state, fastenings: { ...facts, bars: [...(facts.bars ?? []), bar] } };
}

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

export function carriedKey(fastening: Fastening, carries: OpeningTry["carries"]) {
  if (fastening.keyId && carries(fastening.keyId)) return fastening.keyId;
  return fastening.alternateKeys?.find(carries);
}

/**
 * What opens `fastening` for this try, or undefined: its key when carried, its word when spoken,
 * or a hand from its inside when it has neither. A sealed fastening opens only to its key.
 */
export function opener(fastening: Fastening, attempt: OpeningTry): Opener | undefined {
  if (carriedKey(fastening, attempt.carries)) return "key";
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

function factOf(facts: readonly CarryingFact[] | undefined, subject: string, fact: string) {
  return facts?.find(
    (record) => record.subject === subject && record.fact === fact && record.value !== undefined,
  )?.value;
}

/** A body's push: its strength's, doubled with a prying tool in hand. */
export function push(facts: readonly CarryingFact[] | undefined, prying: boolean) {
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
  facts: readonly CarryingFact[] | undefined,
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
export function sensing(facts: readonly CarryingFact[] | undefined, lit: boolean): Sensing {
  const own = factOf(facts, "visitor", "senses");
  const has = (sense: string) => !Array.isArray(own) || own.includes(sense);
  if (lit && has("sight")) return "sight";
  return has("touch") ? "touch" : undefined;
}

/** What the mechanism itself suggests, even when trying to close an open fastening. */
export function openingClue(
  fastening: Fastening,
  sensing: NonNullable<Sensing>,
  inside: boolean,
  keyName?: string,
) {
  const feel = sensing === "sight" ? "You see" : "You feel";
  const said: string[] = [];
  if (fastening.keyId !== undefined)
    said.push(
      keyName !== undefined ? `${capitalized(keyName)} might fit it.` : `${feel} a keyhole.`,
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
    said.push(inside ? "It opens by hand from this side." : "It is fastened from the other side.");
  return said.join(" ");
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
  /** What the visitor knows of each thing set against it: by name on their side, as a sentence begins with it, else unseen. */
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
        : `${brace.name} is set against it; take it away first.`,
    );
  if (!sensing) return said.join(" ");
  if (fastening && input.fastened) {
    said.push(openingClue(fastening, sensing, input.attempt.inside, input.keyName));
    if (fastening.sealed) return said.join(" ");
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

export interface FasteningState {
  readonly latches?: Readonly<Record<string, FasteningCondition>> | undefined;
  readonly braces?: readonly Brace[];
}
/** A fastening's condition at `turn`: as the pack starts it until an act changes it. */
export function fasteningCondition(turn: FasteningState, fastening: Fastening): FasteningCondition {
  // Only the turn's own entries: an id such as `constructor` must not read an inherited value.
  const latched =
    turn.latches && Object.hasOwn(turn.latches, fastening.id)
      ? turn.latches[fastening.id]
      : undefined;
  return latched ?? (fastening.fastened ? "fastened" : "open");
}
/** Resolve the whole utterance once, before any of the matching locks opens. */
export function spokenFastenings(
  policy: Pick<VisitorMap, "spaces" | "fastenings">,
  state: WorldState,
  spaceId: string,
  speech: { readonly kind: "say" | "whisper" | "emote"; readonly text: string },
) {
  if (!policy.fastenings || speech.kind === "emote") return;
  const ids: string[] = [];
  for (const item of policy.fastenings) {
    if (
      !item.word ||
      item.sealed ||
      (speech.kind === "whisper" && !item.allowWhisper) ||
      !sameWord(item.word, speech.text) ||
      fasteningCondition(state.fastenings ?? {}, item) !== "fastened"
    )
      continue;
    const { on } = item;
    if ("entityId" in on) {
      const thing = findEntity(state.entities, on.entityId);
      if (
        !thing ||
        !solidEnd(state, on.entityId) ||
        (item.to && !solidEnd(state, item.to)) ||
        thing.spaceId !== spaceId
      )
        continue;
    } else if (on.spaceId !== spaceId) {
      const destination = policy.spaces
        .find((room) => room.id === on.spaceId)
        ?.exits.find((exit) => exit.name === on.exit)?.to;
      if (destination !== spaceId || returnExit(policy.spaces, on.spaceId, on.exit) === undefined)
        continue;
    }
    ids.push(item.id);
  }
  return ids.length ? ({ type: "fastenings.opened", payload: { ids } } as const) : undefined;
}

/** The braces whose things still lie loose where they were set. */
export function activeBraces(turn: MobilityState & FasteningState): Brace[] {
  return (turn.braces ?? []).filter((brace) => {
    if (turn.possessions.some(({ objectId }) => objectId === brace.objectId)) return false;
    const entity = turn.state.entities.find(({ objectId }) => objectId === brace.objectId);
    return entity?.spaceId === brace.spaceId && entity.containment?.containerId === undefined;
  });
}

export interface FasteningHold {
  readonly fastening: Fastening | undefined;
  readonly condition: FasteningCondition | undefined;
  readonly inside: boolean;
  readonly own: readonly Brace[];
  readonly far: readonly Brace[];
}

/** A lid or tie can be reached from the side of the thing itself. */
export function thingFasteningHold(
  fastenings: readonly Fastening[],
  state: FasteningState,
  entityId: string,
  world?: WorldState,
) {
  const fastening = fasteningOn(fastenings, [], { entityId });
  if (
    !fastening ||
    (world && (!solidEnd(world, entityId) || (fastening.to && !solidEnd(world, fastening.to))))
  )
    return undefined;
  return {
    fastening,
    condition: fasteningCondition(state, fastening),
    inside: true,
    own: [],
    far: [],
  } as const;
}

/** Resolve both faces to one fastening. Braces on the near side must be picked up. */
export function doorHold(
  fastenings: readonly Fastening[],
  spaces: Spaces,
  before: FasteningState & { readonly spaceId: string },
  exit: string,
) {
  const way = spaces
    .find(({ id }) => id === before.spaceId)
    ?.exits.find(({ name }) => name === exit);
  if (!way) return undefined;
  const fastening = fasteningOn(fastenings, spaces, { spaceId: before.spaceId, exit });
  const back = returnExit(spaces, before.spaceId, exit);
  const braces = before.braces ?? [];
  return {
    fastening,
    condition: fastening && fasteningCondition(before, fastening),
    inside:
      fastening !== undefined && "spaceId" in fastening.on
        ? fastening.on.spaceId === before.spaceId
        : true,
    own: braces.filter((brace) => brace.spaceId === before.spaceId && brace.exit === exit),
    far: braces.filter((brace) => brace.spaceId === way.to && brace.exit === back),
    farSpace: way.to,
  };
}
/**
 * The force that keeps a hold shut against a push from this side, by the things' masses as
 * they are now: a board broken off a mended chair weighs what it does, not what the pack says.
 */
export function fasteningResistance(hold: FasteningHold, facts: readonly CarryingFact[]) {
  const fastened = hold.condition === "fastened" ? hold.fastening!.withstands : 0;
  return fastened + braceHold(facts, hold.far);
}
export function holdsFast(hold: FasteningHold) {
  return hold.condition === "fastened" || hold.own.length > 0 || hold.far.length > 0;
}

/** Decide an ordinary opening or closing after the caller has established reach. */
export function changeFastening(
  hold: FasteningHold,
  kind: "fasten" | "unfasten",
  attempt: Omit<OpeningTry, "inside"> & { readonly liesHere: (id: string) => boolean },
) {
  const { fastening, condition, inside } = hold;
  if (!fastening) return { ok: false, code: "not-fastened" } as const;
  if (condition === "broken") return { ok: false, code: "broken" } as const;
  if ((kind === "unfasten") !== (condition === "fastened"))
    return { ok: false, code: "fastening-unchanged" } as const;
  const by = opener(fastening, { ...attempt, inside });
  if (!by) return { ok: false, code: "fastened" } as const;
  if (
    kind === "fasten" &&
    fastening.to !== undefined &&
    "entityId" in fastening.on &&
    !(attempt.liesHere(fastening.on.entityId) && attempt.liesHere(fastening.to))
  )
    return { ok: false, code: "apart" } as const;
  return {
    ok: true,
    by,
    fasteningId: fastening.id,
    condition: kind === "unfasten" ? "open" : "fastened",
  } as const;
}

/** A failed push reveals no strength comparison through bars or a hidden trait. */
export function anotherCanForce(policy: CarryingMap, hold: FasteningHold, pry: boolean) {
  return (
    !hold.far.length &&
    !hold.own.length &&
    otherBuild(
      policy,
      ({ facts }) =>
        !!facts &&
        !facts.some((row) => row.subject === "visitor" && row.fact === "strength" && row.secret) &&
        forceFastening(hold, facts, pry).ok,
    )
  );
}

/** A push must exceed the combined resistance. Only a fastening still shut breaks. */
export function forceFastening(
  hold: FasteningHold,
  facts: readonly CarryingFact[],
  prying: boolean,
) {
  if (hold.own.length) return { ok: false, code: "fastened" } as const;
  const fastened = hold.condition === "fastened";
  if (fastened && hold.fastening?.sealed) return { ok: false, code: "sealed" } as const;
  if (!fastened && !hold.far.length) return { ok: false, code: "not-fastened" } as const;
  if (push(facts, prying) <= fasteningResistance(hold, facts))
    return { ok: false, code: "fastened" } as const;
  return {
    ok: true,
    ...(fastened && { fasteningId: hold.fastening!.id }),
    displaced: hold.far,
  } as const;
}

/** Light and handling both need the current lids, including bars laid over them. */
export function lidStates(
  policy: Pick<VisitorMap, "fastenings">,
  state: Pick<WorldState, "fastenings">,
) {
  const lids = new Map<string, boolean>();
  for (const item of policy.fastenings ?? []) {
    if ("entityId" in item.on && item.to === undefined)
      lids.set(item.on.entityId, fasteningCondition(state.fastenings ?? {}, item) !== "fastened");
  }
  for (const bar of state.fastenings?.bars ?? []) lids.set(bar.targetId, false);
  return lids;
}

/** The map as this world's lids and ties leave it for sight, reach and handling. */
export function withFastenings<Map extends VisitorMap>(policy: Map, state: WorldState): Map {
  if ((!policy.fastenings && !state.fastenings?.bars?.length) || !policy.mobility) return policy;
  const lids = lidStates(policy, state);
  const ties = [];
  for (const item of policy.fastenings ?? []) {
    if (!("entityId" in item.on) || item.to === undefined) continue;
    const objectId = item.on.entityId;
    if (
      fasteningCondition(state.fastenings ?? {}, item) === "fastened" &&
      solidEnd(state, objectId) &&
      solidEnd(state, item.to)
    )
      ties.push({ objectId, to: item.to });
  }
  return {
    ...policy,
    mobility: {
      ...policy.mobility,
      lids: Array.from(lids, ([objectId, open]) => ({ objectId, open })),
      ties,
    },
  };
}

/** Whether a fastened tie joins the thing, or what it holds, to something that would stay behind. */
export function tiedToAnother(policy: VisitorMap, state: WorldState, id: string): boolean {
  if (!policy.fastenings) return false;
  const along: ReadonlySet<string> = withContents(state.entities, [id]);
  return (withFastenings(policy, state).mobility?.ties ?? []).some(
    ({ objectId, to }) => along.has(objectId) !== along.has(to),
  );
}

export function livingDoor(
  policy: Pick<VisitorMap, "fastenings" | "spaces">,
  state: WorldState,
  spaceId: string,
  exit: string,
) {
  if (!policy.fastenings && !state.fastenings?.braces.length) return;
  const braces = state.fastenings?.braces.filter((brace) => !brace.support) ?? [];
  return doorHold(
    policy.fastenings ?? [],
    policy.spaces,
    { ...state.fastenings, braces, spaceId },
    exit,
  );
}
export function passageHeld(
  policy: Pick<VisitorMap, "fastenings" | "spaces">,
  state: WorldState,
  spaceId: string,
  exit: string,
) {
  if (spanCapacity(policy, state, spaceId, exit) === 0) return true;
  const waters = state.elements?.waters;
  const to =
    waters || state.structure
      ? policy.spaces.find((s) => s.id === spaceId)?.exits.find((e) => e.name === exit)?.to
      : undefined;
  if (
    to &&
    state.structure?.some((part) => {
      if (part.build?.interior !== to) return false;
      const thing = findEntity(state.entities, part.id);
      return (
        !part.standingAt ||
        isAsh(state, part.id) ||
        !thing ||
        thing.spaceId !== part.build.site ||
        thing.damage?.fallen ||
        thing.useCondition?.broken ||
        thing.useCondition?.consumed ||
        thing.heldBy ||
        thing.containment?.containerId
      );
    })
  )
    return true;
  if (waters) {
    const back = returnExit(policy.spaces, spaceId, exit);
    if (
      waters.some((body) =>
        body.closes?.some(
          (c) =>
            body.level > c.above &&
            ((body.spaceId === spaceId && c.exit === exit) ||
              (body.spaceId === to && c.exit === back)),
        ),
      )
    )
      return true;
  }
  const hold = livingDoor(policy, state, spaceId, exit);
  return hold !== undefined && holdsFast(hold);
}
export function describeHold(
  hold: FasteningHold | undefined,
  subject: string,
  name: (id: string, initial?: boolean) => string,
) {
  if (!hold) return "";
  const words =
    hold.fastening && hold.condition
      ? " " +
        conditionWords(
          hold.fastening,
          hold.condition,
          subject,
          hold.fastening.to && name(hold.fastening.to),
        )
      : "";
  return (
    words +
    forceMarks(hold) +
    hold.own.map((b) => ` ${name(b.objectId, true)} braces ${subject}.`).join("") +
    (hold.far.length ? ` Something braces ${subject} from the other side.` : "")
  );
}

export function forceMarks(hold: FasteningHold | undefined) {
  return hold?.condition === "broken" ? " The fastening bears marks of force." : "";
}

/** A deferred crossing remembers its destination. Check the doors again at departure. */
export function destinationHeld(
  policy: Pick<VisitorMap, "spaces" | "fastenings"> | undefined,
  state: WorldState,
  from: string | undefined,
  to: string,
) {
  if (!policy || !from) return false;
  const ways = policy.spaces
    .find((room) => room.id === from)
    ?.exits.filter((exit) => exit.to === to && !wayHelpDenial(exit));
  return !!ways?.length && ways.every((exit) => passageHeld(policy, state, from, exit.name));
}
