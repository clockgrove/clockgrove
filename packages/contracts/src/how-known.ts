import type {
  BeliefRevisedPayload,
  EpisodeRecordedPayload,
  PerceptionModality,
  PerceptionRecordedPayload,
} from "./cognitive-events.js";
import { type BelievedPart, DEED_FACTS, type DeedFact } from "./deeds.js";
import { memorySearchText } from "./disclosure.js";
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
  const way = MODALITY_WAYS[modality];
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

/** One episode of a belief's evidence, with the perception it rests on. */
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

/**
 * How a character knows what it believes. `belief` is a revision its evidence made, never one that
 * consolidation or upkeep did, and `grounds` are the episodes its provenance names.
 */
export function beliefHow(
  belief: Pick<BeliefRevisedPayload, "deed" | "provenance">,
  grounds: readonly BeliefGround[],
): KnownFrom | undefined {
  const { deed, provenance } = belief;
  const from = grounds.map((ground): GuessGround => {
    const how = groundHow(ground);
    return {
      text: memorySearchText("episode", ground.episode).replace(/^episode /u, ""),
      ...(how && { how }),
    };
  });
  const guessed = (rest: readonly GuessGround[]): HowKnown | undefined =>
    rest.length === 0 ? undefined : { way: "guessed", from: rest };
  if (deed !== undefined) {
    const marks = `marks left on ${deed.thingId ?? "something"}`;
    const known = ({ source, tellerId }: Pick<BelievedPart, "source" | "tellerId">): HowKnown =>
      source === "told"
        ? { way: "told", tellerId: tellerId! }
        : source === "trace"
          ? ((provenance.acquisition === "inference" ? guessed(from) : undefined) ?? {
              way: "guessed",
              from: [{ text: marks }],
            })
          : { way: source === "seen" ? "saw" : "heard" };
    const apart = (part: KnownPart, held: BelievedPart | undefined) =>
      held === undefined || (held.source === deed.source && held.tellerId === deed.tellerId)
        ? []
        : [{ part, how: known(held) }];
    const parts = [
      ...(deed.doer?.personId === undefined ? [] : apart("who", deed.doer)),
      ...DEED_FACTS.flatMap((fact) => apart(FACT_PARTS[fact], deed.details?.[fact])),
    ];
    const how = provenance.acquisition === "inference" ? guessed(from) : known(deed);
    if (how === undefined) return undefined;
    return {
      how: { ...how, ...(deed.doer?.personId === undefined && { unknownWho: true as const }) },
      ...(parts.length > 0 && { parts }),
    };
  }
  if (provenance.acquisition === "inference") {
    const how = guessed(from);
    return how && { how };
  }
  if (provenance.acquisition === "consolidation") return undefined;
  const [how] = from.flatMap((ground) => ground.how ?? []);
  // Such a belief is of a thing, so whoever was there does not matter.
  if (how === undefined) return undefined;
  return { how: how.way === "told" ? how : { way: how.way } };
}
