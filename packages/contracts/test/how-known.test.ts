// test-tier: 0
// test-seconds: 1
// test-claim: How a character knows a thing comes from its own records, and its words tell no more.
import { expect, it } from "vitest";
import { asksHowKnown, howKnownAnswer, knownWords } from "../src/client.js";
import {
  type BeliefGround,
  type BeliefRevisedPayload,
  beliefHow,
  decodeReplySources,
  guessGround,
  type PerceivedGround,
  perceivedHow,
} from "../src/index.js";

type Perception = PerceivedGround["perception"];
const perception = (
  modality: Perception["modality"],
  perceived: object = {},
  detailLevel: Perception["detailLevel"] = "full",
): Perception => ({
  modality,
  detailLevel,
  perceived: { simulationTime: 1, spaceId: "hall", regionIds: [], ...perceived },
});
const wren = { actorId: "wren" };
const wordsOf = (sourceEventType: string, sensed: Perception, more = {}) => {
  const how = perceivedHow({ ownerId: "mara", sourceEventType, perception: sensed, ...more });
  return how && knownWords({ how });
};

it("names the sense or the teller, and says so when it did not see who it was", () => {
  const moved = "movement.completed";
  expect(wordsOf(moved, perception("sight", wren))).toBe("I saw it");
  expect(wordsOf(moved, perception("sound", wren))).toBe("I heard it");
  expect(wordsOf(moved, perception("touch", wren))).toBe("I touched it");
  expect(wordsOf(moved, perception("smell", wren))).toBe("I smelled it");
  expect(wordsOf(moved, perception("sound", {}, "reduced"))).toBe(
    "I heard it and did not see who it was",
  );
  // A tool's use is recorded as a sound, with its handling for whoever saw it.
  const handling = { act: "struck", name: "Ada", thing: "Desk", tool: "Hammer" };
  expect(wordsOf("visitor.use", perception("sound", { handling }))).toBe("I saw it");
  expect(wordsOf("visitor.use", perception("sound"))).toBe("I heard it and did not see who it was");
  expect(wordsOf(moved, perception("sight", {}, "reduced"))).toBe(
    "I saw it and could not tell who it was",
  );
  expect(wordsOf(moved, perception("system", wren))).toBeUndefined();
  const told = (targetId: string) => perception("social", { ...wren, targetId });
  expect(wordsOf("social.told", told("mara"))).toBe("wren told me");
  // Words said to another were only overheard.
  expect(wordsOf("social.told", told("tobias"))).toBe("I heard it");
  const speech = { speakerId: "ash", caughtWords: true };
  expect(wordsOf("VisitorSpeech", perception("sound"), speech)).toBe("ash told me");
});

const ground = (sourceEventType: string, sensed: Perception): BeliefGround => ({
  episode: {
    sourceEventType,
    provenance: { ownerActorId: "mara" },
    participants: ["wren"],
    place: { spaceId: "hall" },
  } as unknown as BeliefGround["episode"],
  perception: sensed,
});
const belief = (acquisition: string, deed?: object) =>
  ({
    provenance: { ownerActorId: "mara", acquisition },
    ...(deed && { deed: { at: 1, since: 1, ...deed } }),
  }) as unknown as BeliefRevisedPayload;
const part = { confidence: 5000, since: 1 };

it("reads a belief's source from its own evidence, part by part", () => {
  const seen = ground("movement.completed", perception("sight", wren));
  const believed = (
    held: BeliefRevisedPayload,
    cause: BeliefGround | undefined = seen,
    from?: Parameters<typeof beliefHow>[2],
  ) => {
    const known = beliefHow(held, cause, from);
    return known && knownWords(known);
  };
  const byWren = { ...part, personId: "wren", source: "seen" };
  expect(believed(belief("direct-perception", { source: "seen", doer: byWren }))).toBe("I saw it");
  expect(believed(belief("direct-perception", { source: "heard" }))).toBe(
    "I heard it and did not see who it was",
  );
  expect(believed(belief("testimony", { source: "told", tellerId: "ash" }))).toBe(
    "ash told me and did not say who it was",
  );
  expect(
    believed(
      belief("direct-perception", {
        source: "trace",
        thingId: "chest",
        doer: { ...byWren, source: "told", tellerId: "ash" },
      }),
    ),
  ).toBe("I guessed it from marks left on chest, and ash told me who it was");
  const guess = { ...belief("inference"), guess: { source: "guessed", ruleId: "r", from: [] } };
  const place = (subject: string) => ({
    proposition: { subject, relation: "is-at", object: "hall" } as const,
    confidence: 5000,
  });
  // What it came from is what it believed, and not whatever set it off.
  expect(
    believed(guess as BeliefRevisedPayload, seen, [
      guessGround(place("pear"), { how: { way: "told", tellerId: "ash" } }),
      guessGround(place("wren"), { how: { way: "saw" } }),
    ]),
  ).toBe("I guessed it from pear is-at hall (ash told me); wren is-at hall (I saw it)");
  // No model's or upkeep's word is a source, and neither is a guess from nothing.
  expect(believed(belief("consolidation"))).toBeUndefined();
  expect(believed(guess as BeliefRevisedPayload)).toBeUndefined();
  expect(beliefHow(belief("direct-perception"), undefined)).toBeUndefined();
});

it("answers how it knows with what it last said, and decodes only whole sources", () => {
  const source = {
    claim: "Wren took the pear.",
    words: "Ash told me",
    how: { way: "told", tellerId: "ash" },
    record: { kind: "belief", id: "belief:1", revision: 2 },
  } as const;
  expect(howKnownAnswer(decodeReplySources([source]))).toBe("Wren took the pear: Ash told me.");
  for (const broken of [
    [],
    [{ ...source, how: { way: "told" } }],
    [{ ...source, how: { way: "guessed", from: [] } }],
    [{ claim: source.claim, words: source.words, how: source.how }],
  ])
    expect(() => decodeReplySources(broken)).toThrow();
  for (const asked of ["How do you know?", "how do you know that", "Who told you?", "Says who?"])
    expect(asksHowKnown(asked)).toBe(true);
  for (const other of ["How do you know Wren?", "Do you know the way?", "How are you?"])
    expect(asksHowKnown(other)).toBe(false);
});
