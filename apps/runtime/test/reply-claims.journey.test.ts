// test-tier: 0
// test-seconds: 1
// test-claim: A model's sentence is sent only when the record it names is one the character was given
//  and the judge finds that the record says it; with no judge, the character uses speakable records.
//  Aloud, it says the first sentences that fit whole, with the sources of those alone.
import type { SentenceVerdict, ShadowDecider } from "@clockgrove/application";
import {
  authoredSources,
  decodeReplySources,
  memoryClaim,
  type Sensed,
  scriptedMemoryAnswer,
  type Told,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { aloud, sourcesSaid, spokenLines } from "../src/guest-talk.js";
import { type PhrasedSentence, sayableRecords, sourcedReply } from "../src/reply-claims.js";
import { type AskedSentence, scriptedJudge } from "./reply-judge.js";

const TOOK = "Wren took the bell.";
const told = { way: "told", tellerId: "persona:ash" } as const;
const memory = (key: string, text: string, how: Sensed | Told) => ({
  key,
  text,
  how,
  record: { kind: "belief", id: key, revision: 1 } as const,
});
const things = [
  { objectId: "wick.wren", label: "Wren Holloway" },
  { objectId: "wick.bell", label: "bell" },
];
const records = sayableRecords({
  memories: [
    memory("m1", TOOK, told),
    memory(
      "m2",
      "belief wick.wren took wick.bell told by persona:ash (active, confidence 6000)",
      told,
    ),
  ],
  said: [],
  scene: {
    revision: "7",
    digest: "Scene:\nYou heard them move noisily.\n- wick.bell: bell (thing), holds 3 water",
    things,
  },
  spaceId: "wick.hall",
  personaId: "persona:ash",
  toolCalls: [
    { callId: "abc", capability: "weather.lookup", status: "succeeded", text: "Rain expected." },
  ],
});
const say = (reply: PhrasedSentence[], judge?: ShadowDecider, deadlineMs?: number) =>
  sourcedReply(
    reply,
    {
      input: "Who took the bell?",
      records,
      things,
      actorId: "wick.mara",
      personaId: "persona:ash",
    },
    judge,
    deadlineMs,
  );
const TOLD = {
  words: "You told me",
  how: told,
  record: { kind: "belief", id: "m1", revision: 1 },
};
/** What the record says itself, as with models off. */
const OWN_WORDS = {
  text: TOOK,
  sources: [{ claim: TOOK, ...TOLD }],
};
const DONT_KNOW = "I don't know.";

it("sends a paraphrase its record supports as it was phrased, with that record's source", async () => {
  const asked: AskedSentence[] = [];
  const judge = scriptedJudge((sentence) => {
    asked.push(sentence);
    return sentence.record === undefined ? "no_claim" : "supported";
  });
  const reply = [
    { text: "Good day." },
    { text: "It was Wren who made off with it.", source: "m1" },
  ];
  expect(await say(reply, judge)).toMatchObject({
    text: "Good day. It was Wren who made off with it.",
    sources: [{ claim: "It was Wren who made off with it.", ...TOLD }],
    judged: [
      { text: "Good day.", verdict: "no_claim" },
      { source: "m1", verdict: "supported" },
    ],
  });
  // The judge reads the record that was named, and no other.
  expect(asked).toEqual([{ text: "Good day." }, { text: reply[1]!.text, record: TOOK }]);
});

it.each<[string, PhrasedSentence, SentenceVerdict]>([
  ["another deed than its record's", { text: "Wren broke the bell.", source: "m1" }, "unsupported"],
  ["a claim that names no record", { text: "It was stolen." }, "unsourced"],
  [
    "a claim beside what it does not know",
    { text: "I don't know where the bell is but I know Wren took it." },
    "unsourced",
  ],
  ["a claim called supported by no record", { text: "Wren took it." }, "supported"],
])("does not send %s", async (_, sentence, verdict) => {
  const reply = await say(
    [sentence],
    scriptedJudge(() => verdict),
  );
  expect(reply).toMatchObject({ text: DONT_KNOW, judged: [{ ...sentence, verdict }] });
  expect(reply.sources).toBeUndefined();
});

it("drops a sentence that names no record the character was given, and asks no judge of it", async () => {
  const never: ShadowDecider = { pick: () => Promise.reject(new Error("asked")) };
  const reply = await say([{ text: "Wren took it.", source: "m9" }], never);
  expect(reply.sources).toBeUndefined();
  expect(reply).toMatchObject({
    text: DONT_KNOW,
    judged: [{ text: "Wren took it.", source: "m9", verdict: "no_record" }],
  });
});

it("gives the records' own words when the judge is late, fails or is not there", async () => {
  const reply = [{ text: "It was stolen." }, { text: "Wren broke the bell.", source: "m1" }];
  expect((await say([{ text: "Wren broke the bell.", source: "m2" }])).text).toBe(DONT_KNOW);
  const late: ShadowDecider = { pick: () => new Promise(() => undefined) };
  // A late call may still be charged, so what it used is counted as unknown.
  expect(await say(reply, late, 1)).toMatchObject({
    ...OWN_WORDS,
    judged: [{ verdict: "unjudged" }, { verdict: "unjudged" }],
    usage: { calls: 1, costMicrousd: null },
  });
  const failing: ShadowDecider = { pick: () => Promise.reject(new Error("down")) };
  // One that leaves a sentence out has not judged the reply.
  const partial: ShadowDecider = {
    pick: async (request) => ({ ...(await scriptedJudge().pick(request)), choices: {} }),
  };
  for (const judge of [failing, partial, undefined])
    expect(await say(reply, judge)).toMatchObject(OWN_WORDS);
  expect((await say([{ text: "It was stolen." }])).text).toBe(DONT_KNOW);
});

it("names a tool's result and a thing in sight as their records, and never what was only heard", async () => {
  const reply = await say(
    [
      { text: "wick.bell is here.", source: "wick.bell" },
      { text: "sill (cave.windowsill-kind@1)", source: "scene" },
      { text: "Scene revision 7, rain intensity 0:" },
      { text: "- wick.bell: bell (thing), holds 3 water", source: "scene" },
      { text: "bell (thing), holds 3 water", source: "wick.bell" },
      { text: "I can see it now." },
      { text: "Ask m1." },
      { text: "Rain is coming.", source: "[tool:abc]" },
      { text: "The bell is here.", source: "wick.bell" },
    ],
    scriptedJudge(),
  );
  expect(reply.text).toBe("Rain is coming. [tool:abc] The bell is here.");
  expect(reply.sources).toMatchObject([
    { how: { way: "told", tellerId: "weather.lookup" }, record: { kind: "tool", id: "abc" } },
    { how: { way: "saw" }, record: { kind: "scene", id: "wick.bell", revision: 7 } },
  ]);
  expect(records.find(({ key }) => key === "scene")?.text).not.toContain("You heard");
});

it("says aloud only the sentences that fit whole, with their sources by place", async () => {
  const padding = "x".repeat(380);
  const reply = await say(
    [
      { text: "Nobody believes Wren took the bell.", source: "m1" },
      ...Array.from({ length: 5 }, () => ({ text: `Well, ${padding}.` })),
      { text: "Wren took the bell.", source: "m1" },
    ],
    scriptedJudge(),
  );
  const said = aloud(reply);
  expect(said).toMatchObject({
    spoken: { sentences: 5 },
    sources: [{ claim: "Nobody believes Wren took the bell.", ...TOLD }],
  });
  expect(said.sources).toHaveLength(1);
  expect(said.text.endsWith(`${padding}.`)).toBe(true);
  expect(aloud(await say([{ text: "Good day." }], scriptedJudge()))).toMatchObject({
    text: "Good day.",
    spoken: { sentences: 1 },
  });
  // A line its author wrote longer than that is one line, and claims no more than is said of it.
  const line = "The bridge is shut. ".repeat(200).trim();
  const authored = aloud({ text: line, sources: authoredSources(line, "wick.mara") });
  expect(authored.text.length).toBeLessThanOrEqual(2_051);
  expect(authored.sources?.map(({ claim }) => claim)).toEqual([authored.text]);
});

it("falls back to perceived labels alone, cut to whole claims, or plain uncertainty", async () => {
  const visible = Array.from({ length: 24 }, (_, index) => ({
    objectId: `wick.thing-${index}`,
    label: `Thing ${index}, ${"y".repeat(80)}`,
  }));
  const lines = visible.map(({ objectId, label }) => `- ${objectId}: ${label} (wick.thing-kind@1)`);
  const scene = sayableRecords({
    memories: [],
    said: [],
    scene: { revision: "7", digest: lines.join("\n"), things: visible },
    spaceId: "wick.hall",
    personaId: "persona:ash",
    toolCalls: [],
  });
  const context = {
    input: "What is here?",
    records: scene,
    things: visible,
    actorId: "a",
    personaId: "b",
  };
  const reply = await sourcedReply([{ text: "Much.", source: "scene" }], context, undefined);
  expect(reply.text.length).toBeGreaterThan(2_048);
  const { text, sources, spoken: said } = aloud(reply);
  const spoken = said!.sentences;
  expect(spoken).toBeGreaterThan(0);
  expect(spoken).toBeLessThan(24);
  const claims = visible.slice(0, spoken).map(({ label }) => `${label} is here.`);
  expect(text).toBe(claims.join(" "));
  expect(sources?.map(({ claim }) => claim)).toEqual(claims);
  expect(spokenLines(text).join(" ")).toBe(text);
  expect(await say([{ text: "Invented", source: "wick.bell" }])).toMatchObject({
    text: "bell is here.",
    sources: [{ claim: "bell is here.", words: "I can see it now" }],
  });
  expect(
    (
      await sourcedReply(
        [{ text: "Much.", source: "scene" }],
        { ...context, things: [] },
        undefined,
      )
    ).text,
  ).toBe(DONT_KNOW);
});

it("offers only the remembered sound identified by each supported sentence", async () => {
  const cue = { witness: "wick.mara", effect: "whistling", distance: 0, lengthMs: 3000 } as const;
  const record = {
    ...memory("m2", "I heard someone whistling by the door.", { way: "heard", unknownWho: true }),
    words: "I heard it and did not see who it was",
    memory: cue,
  };
  const context = {
    input: "What happened?",
    actorId: cue.witness,
    personaId: "persona:ash",
    things,
    records: [record],
  };
  const sentences = [
    "I heard a whistle.",
    "I heard something.",
    "It was by the door.",
    "Oí a alguien silbar.",
  ].map((text) => ({ text, source: record.key }));
  // Script only the external decision. Exercise the request and the real source projection.
  let asked: Parameters<ShadowDecider["pick"]>[0] | undefined;
  const judge: ShadowDecider = {
    async pick(request) {
      asked = request;
      const result = await scriptedJudge().pick(request);
      return {
        ...result,
        label: "supported_sound",
        choices: { s1: "supported", s2: "supported", s3: "supported_sound" },
      };
    },
  };
  const reply = await sourcedReply(sentences, context, judge);
  expect(asked?.options).toHaveProperty("supported_sound");
  expect(asked?.choices?.s3?.options).toHaveProperty("supported_sound");
  expect(JSON.parse(asked!.state).records.m2).toEqual({
    text: record.text,
    knownBy: record.words,
    effect: "whistling",
  });
  expect(decodeReplySources(reply.sources).map((s) => [s.claim, s.memory])).toEqual([
    ["I heard a whistle.", cue],
    ["I heard something.", undefined],
    ["It was by the door.", undefined],
    ["Oí a alguien silbar.", cue],
  ]);
  expect(reply.cut.first(2).sources?.map((s) => s.memory)).toEqual([cue, undefined]);
  const late: ShadowDecider = { pick: () => new Promise(() => undefined) };
  for (const unavailable of [late, undefined]) {
    const fallback = await sourcedReply(sentences, context, unavailable, 1);
    expect(fallback.text).toContain(record.text);
    expect(fallback.sources?.map((s) => s.memory)).toEqual([undefined]);
  }
});

const witness = {
  input: "What happened?",
  actorId: "wick.mara",
  personaId: "persona:ash",
  things: [{ objectId: "wick.mara", label: "Mara" }, ...things],
  records: [
    ...records,
    { ...memory("seen", "Wren rang the bell", { way: "saw" }), words: "I saw it" },
    {
      ...memory("heard", "Wren ran away", { way: "told", tellerId: "wick.bettany" }),
      words: "Bettany Crake told me",
    },
  ],
};

it("keeps supported answers about a witness's evidence", async () => {
  for (const [input, text, source] of [
    ["Who told you about the bell?", "Bettany Crake told me.", "heard"],
    ["Did you see Wren ring the bell?", "Yes, I saw it.", "seen"],
  ] as const) {
    expect(
      await sourcedReply([{ text, source }], { ...witness, input }, scriptedJudge()),
    ).toMatchObject({ text, sources: [{ claim: text }] });
  }
});

it("separates unpunctuated sentences with and without a judge", async () => {
  const reply = [
    { text: "Wren rang it", source: "seen" },
    { text: "She fled", source: "heard" },
  ];
  expect((await sourcedReply(reply, witness, undefined)).text).toBe(
    "Wren rang the bell. Wren ran away.",
  );
  expect((await sourcedReply(reply, witness, scriptedJudge())).text).toBe(
    "Wren rang it. She fled.",
  );
});

it("omits the speaker from scene fallback", async () => {
  expect((await sourcedReply([{ text: "Here.", source: "scene" }], witness, undefined)).text).toBe(
    "Wren Holloway is here. bell is here.",
  );
});

it("separates complete scripted memories without doubling punctuation", () => {
  const claims = ["I found the bell.", "I left it."].map((claim) => ({ claim, words: "I saw it" }));
  expect(scriptedMemoryAnswer(claims, 0)).toBe("I remember: I found the bell. I left it.");
});

it("preserves dotted prose in quotations and supported speech", async () => {
  const text =
    'She said "Meet me at 6 p.m. by J.R. Hale’s gate, e.g. after the stop.Come via example.com."';
  expect(memoryClaim(text, witness.actorId, witness.personaId)).toBe(text);
  expect((await sourcedReply([{ text, source: "heard" }], witness, scriptedJudge())).text).toBe(
    text,
  );
});

it("names unnamed participants as people in every position", () => {
  for (const people of [
    "wick.mara, wick.guest",
    "wick.guest, wick.mara",
    "wick.guest, wick.other",
  ]) {
    const phrase = people.includes("mara") ? "between someone and me" : "between two people";
    expect(
      memoryClaim(
        `There was a conversation involving ${people} in wick.mill`,
        witness.actorId,
        witness.personaId,
      ),
    ).toBe(`There was a conversation ${phrase} in that place`);
  }
});

it("journals only complete source words attached to the claim", () => {
  for (const record of witness.records.slice(-2)) {
    const source = { ...record, claim: TOOK };
    const rest = record.key === "seen" ? "glint under her coat" : "to greet you";
    expect(sourcesSaid([`${TOOK} ${record.words} ${rest}.`], [source])).toEqual([[]]);
    expect(sourcesSaid([`${TOOK} She fled. ${record.words}.`], [source])).toEqual([[]]);
    expect(sourcesSaid([`Wren took the bell: ${record.words}.`], [source])).toEqual([
      [{ claim: TOOK, words: record.words, way: record.how.way, lines: [] }],
    ]);
  }
});
