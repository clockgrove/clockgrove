// test-tier: 0
// test-seconds: 1
// test-claim: A model's reply says of the world only what a record it names holds, with that record's source.
import type { Sensed, Told } from "@clockgrove/contracts";
import { QUOTED_WORDS_MARKER } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { sayableRecords, sourcedReply } from "../src/reply-claims.js";

const things = [
  { objectId: "wick.wren", label: "Wren Holloway" },
  { objectId: "wick.bell", label: "bell" },
  { objectId: "wick.mara", label: "Mara Venn" },
];
const told = { way: "told", tellerId: "persona:ash" } as const;
const quoting = (words: string) =>
  `episode VisitorSpeech persona:ash in wick.hall. I heard visitor persona:ash say; their words, ${QUOTED_WORDS_MARKER} ${JSON.stringify(words)}`;
const memory = (key: string, text: string, how: Sensed | Told) => ({
  key,
  text,
  how,
  record: { kind: text.startsWith("belief") ? "belief" : "episode", id: key, revision: 1 } as const,
});
const records = sayableRecords({
  memories: [
    memory(
      "m1",
      "belief wick.wren took wick.bell told by persona:ash (active, confidence 6000)",
      told,
    ),
    memory("m2", "episode movement.completed  in wick.hall", { way: "heard", unknownWho: true }),
    memory("m3", quoting("The mill is shut. Did Wren burn it? I lost my pear."), told),
    memory("m4", "episode movement.completed wick.wren in wick.hall", {
      way: "heard",
      unknownWho: true,
    }),
    memory("m5", "belief wick.wren broke wick.bell seen (contradicted, confidence 100)", {
      way: "saw",
    }),
  ],
  said: [],
  scene: {
    revision: "7",
    digest:
      "Scene:\nYou heard them move noisily.\n- wick.bell: bell (thing), holds 3 water (offerable)",
    things,
  },
  spaceId: "wick.hall",
  actorId: "wick.mara",
  personaId: "persona:ash",
  toolCalls: [
    { callId: "abc", capability: "weather.lookup", status: "succeeded", text: "Rain expected." },
    { callId: "bad", capability: "weather.lookup", status: "failed", text: "" },
  ],
});
const say = (reply: string, claims: readonly (readonly [string, string])[] = [], input = "Hm.") =>
  sourcedReply(
    { reply, claims: claims.map(([says, source]) => ({ says, source })) },
    { input, records, things, actorId: "wick.mara", personaId: "persona:ash" },
  );
const NOTHING = { text: "I don't know." };

it("sends a claim with its record's source, and none that says other than its record", () => {
  expect(say("Good day.", [["Wren took the bell", "m1"]])).toEqual({
    text: "Good day. Wren took the bell. You told me.",
    sources: [
      {
        claim: "Wren took the bell.",
        words: "You told me",
        how: told,
        record: { kind: "belief", id: "m1", revision: 1 },
      },
    ],
  });
  for (const [says, source, words] of [
    ["Something moved in the hall.", "m2", "I heard it and did not see who it was"],
    ["Someone took the bell.", "m1", "You told me"],
    ["The mill is shut.", "m3", "You told me"],
    ["You lost your pear.", "m3", "You told me"],
    ["The bell is here.", "wick.bell", "I can see it now"],
    ["The bell holds 3 water.", "wick.bell", "I can see it now"],
  ] as const)
    expect(say("", [[says, source]]).text).toBe(`${says} ${words}.`);
  expect(say("", [["The bell is here.", "wick.bell"]]).sources?.[0]?.record).toEqual({
    kind: "scene",
    id: "wick.bell",
    revision: 7,
  });
  for (const [says, source] of [
    ["Wren took the bell.", "m9"],
    // It never knew who it was, nor may it name whoever else was there.
    ["Wren moved in the hall.", "m2"],
    ["Tobias moved in the hall.", "m2"],
    ["Wren moved in the hall.", "m4"],
    // Another deed, another doer, the two exchanged, and what a record says no longer.
    ["Wren broke the bell.", "m1"],
    ["Tobias took the bell.", "m1"],
    ["Tobias took the bell, and Wren too, says Oswin.", "m1"],
    ["The bell took Wren.", "m1"],
    ["I took the bell.", "m1"],
    ["Wren broke the bell.", "m5"],
    ["I saw Wren take the bell.", "m1"],
    ["Wren did not take the bell.", "m1"],
    ["The king is dead.", "m1"],
    // What was asked of it is not what it was told, and the visitor's pear is not its own.
    ["Wren burned it.", "m3"],
    ["I lost my pear.", "m3"],
    ["The bell is gone.", "wick.bell"],
    ["I heard them move noisily.", "scene"],
  ] as const)
    expect([says, say("", [[says, source]])]).toEqual([says, NOTHING]);
});

it("holds a sentence that cites a tool's result to what that result says", () => {
  expect(say("Good day. Rain expected. [tool:abc]")).toEqual({
    text: "Good day. Rain expected. [tool:abc] weather.lookup told me.",
    sources: [
      {
        claim: "Rain expected. [tool:abc]",
        words: "weather.lookup told me",
        how: { way: "told", tellerId: "weather.lookup" },
        record: { kind: "tool", id: "abc", revision: 0 },
      },
    ],
  });
  expect(say("The lookup failed [tool:bad].").sources).toHaveLength(1);
  for (const claim of [
    "The mill burned last night [tool:abc].",
    "I saw Tobias kill everyone [tool:abc].",
    "No rain expected [tool:abc].",
    "Rain expected [tool:invented].",
  ])
    expect([claim, say(claim)]).toEqual([claim, NOTHING]);
});

it("leaves out whatever a reply says by itself that is not known to claim nothing", () => {
  for (const claim of [
    "It was stolen.",
    "Stolen.",
    "It is not here.",
    "That is where the bell went.",
    "Wren took the bell.",
    "I saw Wren by the well.",
    "I can tell you Wren took it.",
    "I think somebody was here.",
    "The mill burned last night.",
    "Someone stole it.",
    "You stole the pear.",
    "I took the bell.",
    "Wren.",
    "Now.",
    "Open.",
    "Look, Wren is dead.",
    "Did you know the mill burned?",
    "Did you know Wren is here?",
    "Why did Wren burn the mill?",
  ])
    expect([claim, say(`Good day. ${claim}`)]).toEqual([claim, { text: "Good day." }]);
  for (const talk of [
    "I don't know who took the bell.",
    "I can't say.",
    "I have heard nothing of it.",
    "Hello there.",
    "Good day, Wren.",
    "Gladly.",
    "I'll ask for that change.",
    "Ask me again later.",
    "Only we two.",
    "A fair trade.",
    "I noted it.",
    "Did Wren take the bell?",
    "What would you like?",
    "That is kind of you.",
    "My name is Mara.",
    "This conversation is private.",
    "I am a model-backed actor.",
  ])
    expect([talk, say(talk, [], "Who took the bell?")]).toEqual([talk, { text: talk }]);
  // It says that it does not know, and not what it says it does not.
  expect(say("I don't know, but Wren had it.")).toEqual(NOTHING);
  expect(say("I don't know why Wren burned the mill.")).toEqual(NOTHING);
  // A bare "Yes." says whatever it was asked, unless that was only to do something.
  expect(say("Yes.", [], "Did Wren take the bell?")).toEqual(NOTHING);
  expect(say("Yes.", [], "Wren took the bell.")).toEqual(NOTHING);
  expect(say("Yes, gladly.", [], "Will you help me?")).toEqual({ text: "Yes, gladly." });
});
