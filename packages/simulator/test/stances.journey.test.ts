// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: By the stances its pack declares and no model, a character tells, keeps, dodges or tells
//  its one lie, stops at something true for that subject alone, and closes a subject to whoever tells
//  it something it knows is false; the record holds what it said beside what it believed, and why;
//  all a message says counts, and no closed subject opens until the truth is brought
import { createHash } from "node:crypto";
import { join } from "node:path";
import { withholdingRule, withStances } from "@clockgrove/contracts";
import { answerSubjects, applyAnswers, type StancesState } from "@clockgrove/domain";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createInMemoryWorldHost, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { loadPack, WORLDS_ROOT } from "./conformance/pack-source.js";
import { ports } from "./scenario/harness.js";

type Rec = Record<string, any>;

const KEEPER = "fixture.keeper";
const fact = (id: string, truth: string, falsehood: string) => ({
  id,
  claims: [
    { id: `${id}-true`, says: `It is ${truth}.`, heard: [truth], true: true },
    { id: `${id}-false`, says: `It is ${falsehood}.`, heard: [falsehood] },
  ],
});
const line = (says: string, ...claims: string[]) => ({ says, claims });
const lines = {
  tell: line("I will tell you all of it."),
  closed: line("Not after what you said."),
};
const ends = { heard: "any" };
const STANCES = {
  schemaVersion: 1,
  subjects: [
    { id: "dish", asked: ["the dish"], facts: [fact("dish", "in the hollow", "on the porch")] },
    { id: "gate", asked: ["the gate"], facts: [fact("gate", "left open", "locked")] },
    { id: "rain", asked: ["the rain"], facts: [fact("rain", "due at noon", "over")] },
    { id: "song", asked: ["the song"], facts: [fact("song", "an old one", "a new one")] },
    // The keeper knows of it and has no stance for it.
    { id: "bell", asked: ["the bell"], facts: [fact("bell", "in the tower", "in the pond")] },
  ],
  characters: [
    {
      actorId: KEEPER,
      believes: ["dish-true", "gate-true", "rain-true", "song-true", "bell-true"],
      subjects: [
        { subject: "song", stance: "tell", ...lines, tell: line("It is an old one.", "song-true") },
        { subject: "gate", stance: "keep", line: line("I'd rather not say."), ends, ...lines },
        {
          subject: "rain",
          stance: "dodge",
          line: line("That song is an old one, you know.", "song-true"),
          ends: { heard: ["rain-true"] },
          ...lines,
        },
        {
          subject: "dish",
          stance: "lie",
          claim: "dish-false",
          line: line("It is on the porch.", "dish-false"),
          ends,
          ...lines,
          tell: line("It is in the hollow. I moved it.", "dish-true"),
        },
      ],
    },
  ],
};

async function packOf(change: (stances: typeof STANCES) => void = () => {}) {
  const loaded = (await loadPack(join(WORLDS_ROOT, "fixture", "reference"))) as Rec;
  const resources = { ...loaded.source.resources };
  const manifest = structuredClone(loaded.source.manifest);
  const at = "policies/behavior.json";
  const behavior = JSON.parse(new TextDecoder().decode(resources[at]));
  // Its subjects share line objects, which a structured clone would keep shared.
  const stances = JSON.parse(JSON.stringify(STANCES)) as typeof STANCES;
  change(stances);
  const policy = { ...behavior.policy, stances };
  resources[at] = new TextEncoder().encode(JSON.stringify({ ...behavior, policy }));
  manifest.policies.find(({ path }: Rec) => path === at).sha256 = createHash("sha256")
    .update(resources[at])
    .digest("hex");
  const source = { ...loaded.source, manifest, resources };
  return { source, built: await buildWorldPack(source, createSimulatorPackPorts(ports)) };
}

async function hostOf(change?: Parameters<typeof packOf>[0]) {
  const { source, built } = await packOf(change);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const { artifact } = built.value;
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(seeded.error.message);
  const host = await createInMemoryWorldHost(
    { artifact, source, genesis: seeded.value.bundle },
    ports,
  );
  const says = async (text: string, from = "ann") =>
    (await host.talk({ actorId: KEEPER, text, from })).text;
  return { host, says };
}

it("answers by the stance the author gave each subject", async () => {
  const { host, says } = await hostOf();
  const before = (await host.snapshot()).state as Rec;

  // Each stance has its own line, and a question that names the truth claims nothing.
  expect(await says("What is the song?")).toBe("It is an old one.");
  expect(await says("Was the gate left open?")).toBe("I'd rather not say.");
  expect(await says("What of the rain?")).toBe("That song is an old one, you know.");
  expect(await says("Where is the dish?")).toBe("It is on the porch.");

  // Something true ends the stance for that subject alone, and for everyone who asks.
  expect(await says("I think the gate was left open.")).toBe("I will tell you all of it.");
  expect(await says("What of the gate?", "bo")).toBe("I will tell you all of it.");
  expect(await says("And the rain?")).toBe("That song is an old one, you know.");

  // Something it knows is false closes the subject to whoever said it, until they bring the truth.
  expect(await says("The rain is over.")).toBe("Not after what you said.");
  expect(await says("But what of the rain?")).toBe("Not after what you said.");
  expect(await says("And the rain?", "bo")).toBe("That song is an old one, you know.");
  expect(await says("Where is the dish?")).toBe("It is on the porch.");
  expect(await says("The rain is not over, it is due at noon.")).toBe("I will tell you all of it.");
  // It knows the lie it told for one, too.
  expect(await says("The dish is on the porch.", "bo")).toBe("Not after what you said.");

  // Nothing but its stances changed: what anyone perceives of the world is as it was.
  const { stances, ...after } = (await host.snapshot()).state as Rec;
  expect({ ...after, revision: before.revision }).toEqual(before);
  expect(stances.ended.map(({ subjectId }: Rec) => subjectId)).toEqual(["gate", "rain"]);
  expect(stances.closed.map(({ subjectId }: Rec) => subjectId)).toEqual(["dish"]);

  const run = (await host.finish()) as Rec;
  expect(run.replay.matches).toBe(true);
  const answers = run.events.map(({ type, payload }: Rec) => {
    expect(type).toBe("social.answered");
    return payload.answers[0];
  });
  const believed = [{ claimId: "dish-true", says: "It is in the hollow." }];
  // A dodge about something else stands beside what it believes of that, too.
  expect(answers[2]).toMatchObject({
    gave: "dodge",
    said: { claims: [{ claimId: "song-true" }] },
    believed: [{ claimId: "rain-true" }, { claimId: "song-true" }],
  });
  expect(answers[3]).toEqual({
    subjectId: "dish",
    stance: "lie",
    gave: "lie",
    said: {
      words: "It is on the porch.",
      claims: [{ claimId: "dish-false", says: "It is on the porch." }],
    },
    believed,
    heard: [],
    reason: { because: "declared" },
  });
  expect(answers.at(-1)).toMatchObject({
    gave: "closed",
    said: { words: "Not after what you said.", claims: [] },
    believed,
    heard: ["dish-false"],
    reason: { because: "heard-false", claimId: "dish-false" },
    closes: { people: [{ principalId: "bo", personaId: "bo" }] },
  });
  expect(answers[4]).toMatchObject({
    stance: "keep",
    gave: "tell",
    reason: { because: "heard-true", claimId: "gate-true" },
  });
});

it("refuses a pack whose lines declare what the character does not believe at the start", async () => {
  const at = "characters[0].subjects";
  for (const [path, change] of [
    [`${at}[2].line.claims[0]`, (all: Rec[]) => (all[2]!.line.claims = ["gate-false"])],
    [`${at}[2].line.claims[0]`, (all: Rec[]) => (all[2]!.line.claims = ["nothing"])],
    [`${at}[2].tell.claims[0]`, (all: Rec[]) => (all[2]!.tell.claims = ["rain-false"])],
    [`${at}[1].closed.claims[0]`, (all: Rec[]) => (all[1]!.closed.claims = ["song-false"])],
    [`${at}[1].closed`, (all: Rec[]) => (all[1]!.closed = "This discussion is over.")],
    [`${at}[3].claim`, (all: Rec[]) => (all[3]!.claim = "dish-true")],
    [`${at}[3].line.claims`, (all: Rec[]) => (all[3]!.line.claims = [])],
    [`${at}[3].line.claims`, (all: Rec[]) => all[3]!.line.claims.push("song-true")],
    [`${at}[1].ends`, (all: Rec[]) => delete all[1]!.ends],
  ] as const) {
    const { built } = await packOf(({ characters }) => change(characters[0]!.subjects));
    expect(built).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: expect.stringContaining(`policy.stances.${path}`) },
    });
  }
  // Nor may a dodge claim what is false, though the character believes it.
  const { built } = await packOf(({ characters: [keeper] }) => {
    keeper!.believes = ["dish-true", "gate-false"];
    const [, , rain] = keeper!.subjects as Rec[];
    rain!.line.claims = ["gate-false"];
    keeper!.subjects = [rain as never];
  });
  expect(built).toMatchObject({
    ok: false,
    error: { path: expect.stringContaining(`${at}[0].line.claims[0]`) },
  });
});

it("takes a line to claim what its author declares, whatever its words", async () => {
  const { host, says } = await hostOf(({ characters, subjects }) => {
    const [, gate, rain, dish] = characters[0]!.subjects as Rec[];
    // Each uses the wordings of claims it does not declare.
    gate!.closed = line("This discussion is over.");
    rain!.line = line("The gate is locked and nobody knows why.");
    dish!.line.says = "It is on the porch. My excuse is an old one.";
    subjects[0]!.asked.push("how did it move");
    subjects[1]!.facts[0]!.claims[1]!.heard.push("shut and barred");
  });
  expect(await says("How did it move?")).toBe("It is on the porch. My excuse is an old one.");
  expect(await says("What of the rain?")).toBe("The gate is locked and nobody knows why.");
  // "Without" denies what follows it, so this claims nothing and closes nothing.
  expect(await says("I left without seeing it on the porch.")).toBe(
    "It is on the porch. My excuse is an old one.",
  );
  expect(await says("The gate was never shut and barred.")).toBe("I'd rather not say.");
  expect(await says("The gate was shut and barred.")).toBe("This discussion is over.");
  const { events } = (await host.finish()) as Rec;
  const answers = events.map(({ payload }: Rec) => payload.answers[0]);
  expect(answers.map(({ heard }: Rec) => heard)).toEqual([[], [], [], [], ["gate-false"]]);
  expect(answers.map(({ said }: Rec) => said.claims.map(({ claimId }: Rec) => claimId))).toEqual([
    ["dish-false"],
    [],
    ["dish-false"],
    [],
    [],
  ]);
});

it("tells what it knows and has no stance for, and hears all of a message", async () => {
  const { host, says } = await hostOf();
  expect(await says("Where is the bell?")).toBe("It is in the tower.");
  expect(await says("The bell is in the pond.")).toBe("I have nothing more to say about that.");
  // The fifth subject gets no line, and the truth said of it counts.
  expect(
    await says("What of the dish, the song, the rain and the bell? The gate was left open.", "bo"),
  ).toBe("It is on the porch.");
  expect(await says("What of the gate?")).toBe("I will tell you all of it.");
  const { events } = (await host.finish()) as Rec;
  expect(events[0].payload.answers[0]).toMatchObject({
    stance: "tell",
    said: { claims: [{ claimId: "bell-true" }] },
    reason: { because: "undeclared" },
  });
  expect(events[2].payload.unanswered).toEqual([
    { subjectId: "song", heard: [] },
    { subjectId: "rain", heard: [] },
    { subjectId: "bell", heard: [] },
    { subjectId: "gate", heard: ["gate-true"], ends: { claimId: "gate-true" } },
  ]);
});

it("keeps a subject closed to all who were there, until the truth is brought", () => {
  let state: StancesState | undefined;
  let commands = 0;
  const alone = { people: [], games: [], everyone: false };
  const person = (name: string) => ({ principalId: name, personaId: name });
  const hears = (name: string, claims: string[], company: typeof alone = alone, silent = false) => {
    const by = { actorId: KEEPER, speaker: person(name) };
    const heard = { subjects: ["rain"], claims };
    commands += 1;
    const answered = answerSubjects(
      STANCES as never,
      state,
      by,
      heard,
      company,
      `c${commands}`,
      silent,
    )!;
    state = applyAnswers(state, { ...by, ...answered });
    return answered;
  };
  const gave = (...asked: Parameters<typeof hears>) => hears(...asked).answers[0]!.gave;

  // Said alone and then again in a game, a falsehood closes the subject for that game.
  const game = {
    ...alone,
    people: [person("ann"), person("bo")] as never[],
    games: ["g"] as never[],
  };
  expect(gave("ann", ["rain-false"])).toBe("closed");
  expect(gave("bo", [], game)).toBe("dodge");
  expect(gave("ann", ["rain-false"], game)).toBe("closed");
  expect(gave("bo", [], game)).toBe("closed");
  expect(state!.closed).toHaveLength(1);

  // However many it is closed to, nobody's closing is lost, and the records stay few.
  const many = Array.from({ length: 1100 }, (_, index) => `liar-${index}`);
  for (const name of many) hears(name, ["rain-false"]);
  expect(many.every((name) => gave(name, []) === "closed")).toBe(true);
  expect(gave("cy", [])).toBe("dodge");
  expect(state!.closed.length).toBeLessThanOrEqual(64);

  // Where another reply stands in for its own, it hears and the record has it say nothing.
  expect(hears("bo", ["rain-true"], game, true)).toMatchObject({
    answers: [],
    unanswered: [{ subjectId: "rain", ends: { claimId: "rain-true" } }],
  });
  expect(gave("ann", [], game)).toBe("tell");
});

it("never owns up to a memory a stance keeps back, whatever else keeps it", () => {
  const own = { actorId: KEEPER, withhold: [{ id: "own", about: ["dish"] }] };
  const both = withStances(own, KEEPER, [{ id: "dish", about: ["dish"] }])!;
  expect(withholdingRule(both, "episode", "the dish")).toBe("stance:dish");
});
