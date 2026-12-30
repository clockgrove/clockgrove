import {
  type ElementRefusal,
  type Elements,
  elementRefusalReason,
  elementRules,
  type FireCue,
  fireCues,
  stepElements,
  toldElements,
  type Where,
} from "./elements.js";
import { bodySenses, type KnownFact, sensedFacts } from "./plain-facts.js";
import type { PrivateGameDefinition, Refusal } from "./private-game.js";

/** A pour, a carried thing held to another, or a burned thing put back, by pack ids. */
export type PlayedAct =
  | { readonly kind: "hold"; readonly objectId: string; readonly targetId: string }
  | { readonly kind: "pour"; readonly objectId: string; readonly into?: string }
  | { readonly kind: "restore"; readonly objectId: string };

/** The acting visitor's place in a cave or an expedition, and what their hands and eyes reach. */
export interface PlayedReach {
  readonly spaceId: string;
  readonly carried: readonly string[];
  /** The loose things and fixtures in view. */
  readonly near: readonly string[];
  /** The light burning in the visitor's hands, if any. */
  readonly lit?: string;
}

/** What burns where, and where the person who takes it in stands. */
interface FireSide {
  readonly elements: Elements;
  readonly where: ReadonlyMap<string, Where>;
  readonly spaceId: string;
}

/** An act as the one command text a cave or an expedition records: its kind, then its ids. */
export function playedKey(act: PlayedAct) {
  const other = act.kind === "hold" ? act.targetId : act.kind === "pour" ? act.into : undefined;
  const ids = other === undefined ? [act.objectId] : [act.objectId, other];
  return `${act.kind} ${JSON.stringify(ids)}` as const;
}

/** The act `playedKey` wrote, or undefined for any other command. */
export function playedAct(key: string): PlayedAct | undefined {
  const [, kind, list] = /^(hold|pour|restore) (\[.*\])$/su.exec(key) ?? [];
  if (!kind) return;
  let ids: unknown;
  try {
    ids = JSON.parse(list!);
  } catch {
    return;
  }
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return;
  const [objectId, other] = ids as string[];
  if (objectId === undefined) return;
  const act: PlayedAct | undefined =
    kind === "restore"
      ? { kind, objectId }
      : kind === "pour"
        ? { kind, objectId, ...(other !== undefined && { into: other }) }
        : other === undefined
          ? undefined
          : { kind: "hold", objectId, targetId: other };
  return act && playedKey(act) === key ? act : undefined;
}

/** The pack with only the facts the elements move or are moved by, and the visitor's senses. */
const movedFacts = (policy: PrivateGameDefinition["policy"]) => ({
  ...policy,
  facts: (policy.facts ?? []).filter(({ fact }) => ["sky", "water", "senses"].includes(fact)),
});

/** What the senses reach of a place's sky and water, where the pack sorts no thing. */
export function placeFacts(
  { policy }: PrivateGameDefinition,
  spaceId: string,
  lit: boolean,
): KnownFact[] {
  return sensedFacts(movedFacts(policy), spaceId, lit, [], []);
}

/**
 * The element rules as a cave or an expedition plays them, or undefined when its pack sorts no
 * material and declares no state. The game's own rules for a thing win: what it names (`played`)
 * never burns, so a game that could be won still can be, and what it measures itself (`measured`,
 * an expedition's light) is no holder: its contents are the game's to count and to tell.
 */
export function playedElements(
  { policy }: PrivateGameDefinition,
  {
    played,
    measured = [],
    bodies,
    called,
  }: {
    readonly played: readonly string[];
    readonly measured?: readonly string[];
    readonly bodies: ReadonlySet<string>;
    readonly called: (id: string) => string;
  },
) {
  const authored = elementRules({ ...policy, fire: policy.game?.fire }, bodies, played);
  if (!authored) return;
  const counted = new Set(measured.filter((id) => authored.capacity.has(id)));
  const rules = {
    ...authored,
    capacity: new Map([...authored.capacity].filter(([id]) => !counted.has(id))),
    start: {
      ...authored.start,
      things: Object.fromEntries(
        Object.entries(authored.start.things).map(([id, thing]) => {
          const { holds: _, amount: __, ...rest } = thing;
          return [id, counted.has(id) ? rest : thing];
        }),
      ),
    },
  };
  const facts = policy.facts ?? [];
  const senses = bodySenses(policy);
  const told = movedFacts(policy);
  const mass = (id: string) => {
    const grams = facts.find((entry) => entry.subject === id && entry.fact === "mass")?.value;
    return typeof grams === "number" ? grams : undefined;
  };

  /** One turn of the elements, from `was` to `where`, with the visitor's own `act` if any. */
  function step(
    before: Elements,
    turn: {
      readonly was: ReadonlyMap<string, Where>;
      readonly where: ReadonlyMap<string, Where>;
      readonly actor: string;
      readonly reach: PlayedReach;
      readonly act?: PlayedAct;
    },
  ) {
    const { was, where, actor, reach, act } = turn;
    return stepElements(
      rules,
      before,
      {
        where,
        was,
        actor,
        // Nothing breaks here and nobody claims a thing, so there are no pieces, none is spared
        // and none holds up another's.
        broken: new Set(),
        pieces: new Map(),
        ...(act?.kind === "restore" && { restored: act.objectId }),
        mass,
        placedBy: () => undefined,
        spared: () => false,
        upholds: () => false,
      },
      act?.kind === "hold"
        ? { ...act, lit: act.objectId === reach.lit }
        : act?.kind === "pour"
          ? { ...act, spaceId: reach.spaceId }
          : undefined,
    );
  }

  return {
    start: rules.start,
    /** Why the visitor cannot pour or hold so, or undefined when they can. */
    refusal(
      elements: Elements,
      where: ReadonlyMap<string, Where>,
      reach: PlayedReach,
      act: Exclude<PlayedAct, { kind: "restore" }>,
    ): Refusal | undefined {
      const other = act.kind === "hold" ? act.targetId : act.into;
      const absent = reachRefusal(reach, act.objectId, other, called);
      if (absent) return absent;
      if (act.kind === "pour" && [act.objectId, act.into].some((id) => id && counted.has(id)))
        return refuse("sealed", act, called);
      const made = step(elements, { was: where, where, actor: "", reach, act });
      return made.ok || made.code === "upholds" ? undefined : refuse(made.code, act, called);
    },
    /** Whether what is poured onto `id` goes into it. */
    holds: (elements: Elements, id: string) => rules.capacity.has(id) && !elements.things[id]?.ash,
    /** One accepted turn: the elements after it, and what it changed in the world's stuff. */
    turn(before: Elements, turn: Parameters<typeof step>[1]) {
      const made = step(before, turn);
      if (!made.ok) throw new Error("An element act must be checked before its turn");
      return { elements: made.elements, matter: made.changes };
    },
    /** What the senses reach of the place and of the `things` in view, by the states they are in. */
    facts(elements: Elements, spaceId: string, lit: boolean, things: readonly string[]) {
      return sensedFacts(
        told,
        spaceId,
        lit,
        things.map((id) => ({ entity: id, shown: id })),
        [],
        (id) => toldElements(rules, elements, id),
      );
    },
    /** The fire cues that begin for someone between two sides; all there are when they arrive. */
    cues(before: FireSide | undefined, after: FireSide): FireCue[] {
      const at = ({ elements, where, spaceId }: FireSide) =>
        fireCues(rules, elements, where, policy.spaces, spaceId, senses);
      const had = new Set(before && at(before).map(({ text }) => text));
      return at(after).filter(({ text }) => !had.has(text));
    },
  };
}

/** Why hands or eyes do not reach what an act names, or undefined when they do. */
function reachRefusal(
  { carried, near }: PlayedReach,
  objectId: string,
  other: string | undefined,
  called: (id: string) => string,
): Refusal | undefined {
  if (!carried.includes(objectId))
    return near.includes(objectId)
      ? { code: "not-carried", reason: `You are not carrying ${called(objectId)}.` }
      : { code: "unknown-target", reason: "There is no such thing here." };
  if (other !== undefined && !carried.includes(other) && !near.includes(other))
    return { code: "unknown-target", reason: "There is no such thing here." };
  return undefined;
}

function refuse(
  code: Exclude<ElementRefusal, "upholds">,
  act: Exclude<PlayedAct, { kind: "restore" }>,
  called: (id: string) => string,
): Refusal {
  return elementRefusalReason(
    code,
    act.kind,
    called(act.objectId),
    act.kind === "hold" ? called(act.targetId) : act.into && called(act.into),
  );
}

/** A pour or hold refused where nothing is sorted: the things in reach, and no effect. */
export function inertRefusal(
  reach: PlayedReach,
  act: Exclude<PlayedAct, { kind: "restore" }>,
  called: (id: string) => string,
): Refusal {
  const other = act.kind === "hold" ? act.targetId : act.into;
  return reachRefusal(reach, act.objectId, other, called) ?? refuse("no-effect", act, called);
}
