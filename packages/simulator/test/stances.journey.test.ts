// test-tier: 0
// test-seconds: 4
// test-claim: By the stances its pack declares and no model, a character tells, keeps, dodges or tells
//  its one lie, stops at something true for that subject alone, and closes a subject to whoever tells
//  it something it knows is false; the record holds what it said beside what it believed, and why

import { createHash } from "node:crypto";
import { join } from "node:path";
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
const lines = { tell: "I will tell you all of it.", closed: "Not after what you said." };
const ends = { heard: "any" };
const STANCES = {
  schemaVersion: 1,
  subjects: [
    { id: "dish", asked: ["the dish"], facts: [fact("dish", "in the hollow", "on the porch")] },
    { id: "gate", asked: ["the gate"], facts: [fact("gate", "left open", "locked")] },
    { id: "rain", asked: ["the rain"], facts: [fact("rain", "due at noon", "over")] },
    { id: "song", asked: ["the song"], facts: [fact("song", "an old one", "a new one")] },
  ],
  characters: [
    {
      actorId: KEEPER,
      believes: ["dish-true", "gate-true", "rain-true", "song-true"],
      subjects: [
        { subject: "song", stance: "tell", ...lines, tell: "It is an old one." },
        { subject: "gate", stance: "keep", line: "I'd rather not say.", ends, ...lines },
        {
          subject: "rain",
          stance: "dodge",
          states: ["song-true"],
          line: "That song is an old one, you know.",
          ends: { heard: ["rain-true"] },
          ...lines,
        },
        {
          subject: "dish",
          stance: "lie",
          claim: "dish-false",
          line: "It is on the porch.",
          ends,
          ...lines,
          tell: "It is in the hollow. I moved it.",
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
  const stances = structuredClone(STANCES);
  change(stances);
  const policy = { ...behavior.policy, stances };
  resources[at] = new TextEncoder().encode(JSON.stringify({ ...behavior, policy }));
  manifest.policies.find(({ path }: Rec) => path === at).sha256 = createHash("sha256")
    .update(resources[at])
    .digest("hex");
  const source = { ...loaded.source, manifest, resources };
  return { source, built: await buildWorldPack(source, createSimulatorPackPorts(ports)) };
}

it("answers by the stance the author gave each subject", async () => {
  const { source, built } = await packOf();
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const { artifact } = built.value;
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(seeded.error.message);
  const host = await createInMemoryWorldHost(
    { artifact, source, genesis: seeded.value.bundle },
    ports,
  );
  const before = (await host.snapshot()).state as Rec;
  const says = async (text: string, from = "ann") =>
    (await host.talk({ actorId: KEEPER, text, from })).text;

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

it("refuses a pack whose lines go against what the character believes at the start", async () => {
  const at = "characters[0].subjects";
  for (const [path, change] of [
    [`${at}[2].states[0]`, (all: Rec[]) => (all[2]!.states = ["song-false"])],
    [`${at}[2].line`, (all: Rec[]) => (all[2]!.line = "The gate is locked, I know that.")],
    [`${at}[3].claim`, (all: Rec[]) => (all[3]!.claim = "dish-true")],
    [`${at}[1].ends`, (all: Rec[]) => delete all[1]!.ends],
  ] as const) {
    const { built } = await packOf(({ characters }) => change(characters[0]!.subjects));
    expect(built).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: expect.stringContaining(`policy.stances.${path}`) },
    });
  }
});
