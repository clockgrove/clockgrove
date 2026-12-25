// test-tier: 1
// test-seconds: 1
// test-claim: A model's reply says of the world only what a record it names holds, with that record's source.
import { expect, it } from "vitest";
import { sayableRecords, sourcedReply } from "../src/reply-claims.js";

const things = [
  { objectId: "wick.wren", label: "Wren Holloway" },
  { objectId: "wick.bell", label: "bell" },
  { objectId: "wick.mara", label: "Mara Venn" },
];
const records = sayableRecords({
  memories: [
    {
      key: "m1",
      text: "belief wick.wren took wick.bell told by persona:ash (active, confidence 6000)",
      how: { way: "told", tellerId: "persona:ash" },
      record: { kind: "belief", id: "belief:1", revision: 2 },
    },
    {
      key: "m2",
      text: "episode movement.completed  in wick.hall",
      how: { way: "heard", unknownWho: true },
      record: { kind: "episode", id: "episode:1", revision: 1 },
    },
  ],
  said: [],
  scene: { revision: "7", digest: "Scene:\n- wick.bell: bell (thing)", things },
  spaceId: "wick.hall",
  personaId: "persona:ash",
  toolCalls: [],
});
const say = (reply: string, claims: readonly (readonly [string, string])[] = [], input = "Hm.") =>
  sourcedReply(
    { reply, claims: claims.map(([says, source]) => ({ says, source })) },
    { input, records, things, actorId: "wick.mara" },
  );

it("sends a claim with its record's source, and none without", () => {
  expect(say("Good day.", [["Wren took the bell", "m1"]])).toEqual({
    text: "Good day. Wren took the bell. You told me.",
    sources: [
      {
        claim: "Wren took the bell.",
        words: "You told me",
        how: { way: "told", tellerId: "persona:ash" },
        record: { kind: "belief", id: "belief:1", revision: 2 },
      },
    ],
  });
  expect(say("", [["Something moved in the hall.", "m2"]]).text).toBe(
    "Something moved in the hall. I heard it and did not see who it was.",
  );
  expect(say("", [["The bell is here.", "wick.bell"]]).sources?.[0]?.record).toEqual({
    kind: "scene",
    id: "wick.bell",
    revision: 7,
  });
  for (const [says, source] of [
    ["Wren took the bell.", "m9"],
    // Its record knows neither who it was, nor that name, nor that it was seen, nor any king.
    ["Wren moved in the hall.", "m2"],
    ["Tobias took the bell, and Wren too, says Oswin.", "m1"],
    ["I saw Wren take the bell.", "m1"],
    ["Wren did not take the bell.", "m1"],
    ["The king is dead.", "m1"],
  ] as const)
    expect(say("", [[says, source]])).toEqual({ text: "I don't know." });
});

it("leaves out what a reply claims by itself, and keeps the rest of its talk", () => {
  for (const claim of [
    "Wren took the bell.",
    "I saw Wren by the well.",
    "I can tell you Wren took it.",
    "I think somebody was here.",
    "The mill burned last night.",
    "Someone stole it.",
    "You stole the pear.",
    "I don't know, but Wren had it.",
    "I took the bell.",
    "Wren.",
  ])
    expect([claim, say(`Good day. ${claim}`)]).toEqual([claim, { text: "Good day." }]);
  for (const talk of [
    "I don't know who took the bell.",
    "I can't say.",
    "Hello there.",
    "Gladly.",
    "I'll ask for that change.",
    "Only we two.",
    "A fair trade.",
    "I noted it.",
    "Did Wren take the bell?",
    "What would you like?",
    "That is kind of you.",
    "My name is Mara.",
    "Yes.",
  ])
    expect([talk, say(talk)]).toEqual([talk, { text: talk }]);
  expect(say("Yes.", [], "Did Wren take the bell?")).toEqual({ text: "I don't know." });
});
