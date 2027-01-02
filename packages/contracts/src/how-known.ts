import type {
  BeliefRevisedPayload,
  EpisodeRecordedPayload,
  PerceptionModality,
  PerceptionRecordedPayload,
} from "./cognitive-events.js";
import { type BelievedPart, DEED_FACTS, type DeedFact } from "./deeds.js";
import { beliefWords } from "./disclosure.js";
import type {
  GuessGround,
  HowKnown,
  KnownFrom,
  KnownPart,
  Sensed,
  SensedWay,
  Told,
} from "./reply-sources.js";

/**
 * How a character knows a thing, read from its own recorded cognition and from nothing else
 * (`docs/protocols/answer-grounding.md`). Each rule answers nothing where the record does not say.
 */

/** Words are heard; what no sense brought (`system`, `interpreted`) was perceived in no way it can name. */
const MODALITY_WAYS: Readonly<Partial<Record<PerceptionModality, SensedWay>>> = {
  sight: "saw",
  sound: "heard",
  social: "heard",
  touch: "touched",
  smell: "smelled",
};

const TOLD_EVENTS: ReadonlySet<string> = new Set(["social.told", "social.taught", "guide.read"]);

/** What a character perceived of one event, as its episode of it rests on. */
export interface PerceivedGround {
  readonly ownerId: string;
  readonly sourceEventType: string;
  readonly perception: Pick<PerceptionRecordedPayload, "detailLevel" | "modality" | "perceived">;
  /** Who made a visitor's sound, or spoke, when its owner could tell. */
  readonly speakerId?: string;
  /** Its owner caught the words that were said. */
  readonly caughtWords?: true;
}

/** How a character knows of an event it perceived; undefined when no sense of it is recorded. */
export function perceivedHow({
  ownerId,
  sourceEventType,
  perception: { detailLevel, modality, perceived },
  speakerId,
  caughtWords,
}: PerceivedGround): Sensed | Told | undefined {
  // A tool's use is recorded as a sound. Only someone who saw it is given its handling.
  const sawUse = sourceEventType === "visitor.use" && perceived?.handling !== undefined;
  const way = sawUse ? "saw" : MODALITY_WAYS[modality];
  if (perceived === undefined || way === undefined) return undefined;
  const who = speakerId ?? perceived.actorId;
  // Words said to someone else were only overheard.
  const toOwner = perceived.targetId === undefined || perceived.targetId === ownerId;
  const told = caughtWords || (TOLD_EVENTS.has(sourceEventType) && toOwner);
  if (told && who !== undefined && who !== ownerId) return { way: "told", tellerId: who };
  // What was seen in full shows whoever did it, if anyone did.
  // Found media speaks for itself.
  const unknownWho =
    who === undefined &&
    sourceEventType !== "visitor.media" &&
    (way !== "saw" || detailLevel === "reduced");
  return { way, ...(unknownWho && { unknownWho }) };
}

/** The episode a belief's evidence is, with the perception it rests on. */
export interface BeliefGround {
  readonly episode: EpisodeRecordedPayload;
  readonly perception?: PerceivedGround["perception"];
}

const groundHow = ({ episode, perception }: BeliefGround) =>
  perception &&
  perceivedHow({
    ownerId: episode.provenance.ownerActorId,
    sourceEventType: episode.sourceEventType,
    perception,
  });

const FACT_PARTS: Readonly<Record<DeedFact, KnownPart>> = {
  thingId: "what",
  ownerId: "whose",
  placeId: "where",
  heard: "sound",
};

/** One belief a guess came from, at the revision the guess names, for the guess to say. */
export function guessGround(
  belief: Pick<BeliefRevisedPayload, "proposition" | "deed" | "confidence">,
  known: KnownFrom | undefined,
  nameOf?: (id: string) => string,
): GuessGround {
  const how = known?.how;
  return { text: beliefWords(belief, nameOf), ...(how && how.way !== "guessed" && { how }) };
}

/**
 * How a character knows what it believes. `belief` is a revision its evidence made, never one that
 * consolidation or upkeep did; `cause` is the episode that made it, and `from` holds what a guess
 * came from (`guessGround`).
 */
export function beliefHow(
  belief: Pick<BeliefRevisedPayload, "deed" | "plan" | "guess" | "provenance">,
  cause: BeliefGround | undefined,
  from: readonly GuessGround[] = [],
  nameOf: (id: string) => string = (id) => id,
): KnownFrom | undefined {
  const { deed, guess, provenance } = belief;
  if (belief.plan) return { how: { way: "told", tellerId: belief.plan.tellerId } };
  if (guess !== undefined) return from.length === 0 ? undefined : { how: { way: "guessed", from } };
  if (deed !== undefined) {
    const known = ({ source, tellerId }: Pick<BelievedPart, "source" | "tellerId">): HowKnown =>
      source === "told"
        ? { way: "told", tellerId: tellerId! }
        : source === "trace"
          ? {
              way: "guessed",
              from: [
                { text: `marks left on ${deed.thingId ? nameOf(deed.thingId) : "something"}` },
              ],
            }
          : { way: source === "seen" ? "saw" : "heard" };
    const apart = (part: KnownPart, held: BelievedPart | undefined) =>
      held === undefined || (held.source === deed.source && held.tellerId === deed.tellerId)
        ? []
        : [{ part, how: known(held) }];
    const parts = [
      ...(deed.doer?.personId === undefined ? [] : apart("who", deed.doer)),
      ...DEED_FACTS.flatMap((fact) => apart(FACT_PARTS[fact], deed.details?.[fact])),
    ];
    return {
      ...(deed.source === "heard" &&
        cause?.perception?.perceived?.sound && {
          memory: { witness: provenance.ownerActorId, ...cause.perception.perceived.sound },
        }),
      how: {
        ...known(deed),
        ...(deed.doer?.personId === undefined && { unknownWho: true as const }),
      },
      ...(parts.length > 0 && { parts }),
    };
  }
  if (provenance.acquisition === "consolidation") return undefined;
  const how = cause && groundHow(cause);
  // Such a belief is of a thing, so whoever was there does not matter.
  if (how === undefined) return undefined;
  return { how: how.way === "told" ? how : { way: how.way } };
}
