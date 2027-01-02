// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: By a rule its pack gives it, a character guesses wrongly from what it truly saw, acts
//   and answers on the guess, and gives it up at sight; no model is called and it replays exactly
import { createHash } from "node:crypto";
import { join } from "node:path";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { createSimulatorPackPorts, runScenario } from "../../src/index.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports } from "./harness.js";

type Rec = Record<string, any>;

const KEEPER = "fixture.keeper";
const DEPENDENT = "fixture.dependent";
const DISH = "fixture.snack-dish";
const HOLLOW = "fixture.cedar-hollow";
const NOON = 8_700_000_000n;
/** A minute past the midnight at which everyone next decides what to do. */
const DECIDED = 8_726_460_000n;

/** The reference pack, whose keeper supposes that who eats of its dish drags it to the hollow. */
async function packOf(guesses: object[]) {
  const loaded = (await loadPack(join(WORLDS_ROOT, "fixture", "reference"))) as Rec;
  const resources = { ...loaded.source.resources };
  const manifest = structuredClone(loaded.source.manifest);
  const put = (path: string, change: (value: Rec) => object) => {
    const old = JSON.parse(new TextDecoder().decode(resources[path]));
    const bytes = new TextEncoder().encode(JSON.stringify(change(old)));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    resources[path] = bytes;
    manifest.policies.find((entry: Rec) => entry.path === path).sha256 = sha256;
  };
  const wants = [{ actorId: KEEPER, thingId: DISH, want: "look", weight: 10000 }];
  const belongings = [{ objectId: DISH, owner: { kind: "character", objectId: KEEPER } }];
  const ownership = { schemaVersion: 1, belongings };
  put("policies/behavior.json", ({ policy, ...behavior }) => ({
    ...behavior,
    policy: { ...policy, ownership, utility: { ...policy.utility, wants } },
  }));
  put("policies/disclosure.json", (disclosure) => ({ ...disclosure, actors: [] }));
  if (guesses.length > 0) put("policies/belief.json", (belief) => ({ ...belief, guesses }));
  const source = { ...loaded.source, manifest, resources };
  const built = await buildWorldPack(source as never, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return { artifact: built.value.artifact, source };
}

afterEach(() => vi.unstubAllGlobals());

const ask = (key: string) => ({
  kind: "ask",
  key,
  actor: KEEPER,
  question: "Is it at the hollow?",
});
const advance = (key: string, to: bigint) => ({ kind: "advance", key, to, mode: "fast-forward" });

async function play(pack: Awaited<ReturnType<typeof packOf>>): Promise<Rec> {
  const scenario = {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "guesses",
    pack: { id: "clockgrove.fixture-hall", version: "1.8.0" },
    steps: [
      advance("noon", NOON),
      {
        kind: "command",
        key: "theft",
        type: "resource.consume",
        version: 1,
        payload: { objectId: DISH, kind: "food", quantity: 1, consumerId: DEPENDENT },
      },
      ask("before"),
      advance("later", DECIDED),
      ask("after"),
    ],
  };
  const [first, second] = [
    await runScenario({ ...pack, scenario }, ports),
    await runScenario({ ...pack, scenario }, ports),
  ];
  if (!first.ok || !second.ok) throw new Error(JSON.stringify([first, second], null, 1));
  expect(Buffer.from(first.value.bytes).equals(Buffer.from(second.value.bytes))).toBe(true);
  const decoded = decodeCanonicalBytes(first.value.bytes);
  if (!decoded.ok) throw new Error("the output does not decode");
  const [main] = (decoded.value as Rec).runs as Rec[];
  expect(main!.replay.matches).toBe(true);
  return main!;
}

it("guesses, goes to look, is wrong and learns so", async () => {
  vi.stubGlobal("fetch", () => {
    throw new Error("a model route was called");
  });
  const rule = {
    id: "eaters-drag-it-off",
    actorIds: [KEEPER],
    when: [{ relation: "took", ownerId: KEEPER, doerId: { any: "eater" } }],
    conclude: { relation: "is-at", subjectId: DISH, placeId: HOLLOW },
    confidence: 6000,
  };
  const [guessing, plain] = [await play(await packOf([rule])), await play(await packOf([]))];

  const beliefs = (run: Rec) =>
    (run.cognition.beliefs as Rec[]).filter(({ provenance }) => provenance.ownerActorId === KEEPER);
  const theft = beliefs(guessing).find(({ proposition }) => proposition.relation === "took")!;
  expect(theft).toMatchObject({ confidence: 9000, deed: { source: "seen" } });
  const [guess, ...since] = beliefs(guessing).filter(
    ({ proposition }) => proposition.object === HOLLOW,
  );
  expect(guess).toMatchObject({
    proposition: { subject: DISH, relation: "is-at", object: HOLLOW },
    confidence: 5400,
    status: "active",
    episodeId: theft.episodeId,
    guess: {
      source: "guessed",
      ruleId: rule.id,
      from: [{ beliefId: theft.beliefId, revision: theft.revision }],
    },
    provenance: { acquisition: "inference", epistemic: "inferred", modelVersion: "none" },
  });

  // It went there for the guess alone, and the dish had never been moved.
  const acts = (run: Rec) =>
    (run.events as Rec[]).flatMap((event) =>
      event.type === "belief.acted" ? [event.payload] : [],
    );
  expect(acts(guessing)).toEqual([
    expect.objectContaining({
      actorId: KEEPER,
      act: "look-for",
      objectId: DISH,
      placeId: HOLLOW,
      outcome: "missing",
      beliefRef: `learned:${guess!.beliefId}@1`,
    }),
  ]);
  expect(since).toHaveLength(1);
  expect(since[0]).toMatchObject({ status: "contradicted", confidence: 0, revision: 2 });
  expect(since[0]).not.toHaveProperty("guess");

  const said = `I believe ${DISH} is at ${HOLLOW}`;
  const answers = (run: Rec) => (run.answers as Rec[]).map(({ answer }) => answer);
  const [before, after] = answers(guessing);
  // It records what it guessed from, and once it has looked, that it saw.
  const ground = `${DEPENDENT} took some of ${DISH}`;
  expect(before).toContain(`${said} (active, confidence 5400)`);
  expect(after).toContain(`${said} (contradicted, confidence 0)`);
  expect(before).not.toContain("I guessed it from");
  expect(after).not.toContain("I saw it");
  const [first, second] = guessing.answers as Rec[];
  expect(second!.sources).toContainEqual(
    expect.objectContaining({
      claim: `${said} (contradicted, confidence 0)`,
      words: "I saw it",
    }),
  );
  const source = (first!.sources as Rec[]).find(({ record }) => record.id === guess!.beliefId);
  expect(source).toMatchObject({
    how: { way: "guessed", from: [{ text: expect.stringContaining(ground), how: { way: "saw" } }] },
    record: { kind: "belief", revision: 1 },
  });

  // Without the rule the same sights lead to no such belief, errand or answer.
  expect(beliefs(plain).filter(({ proposition }) => proposition.object === HOLLOW)).toEqual([]);
  expect(acts(plain)).toEqual([]);
  expect(answers(plain).join()).not.toContain(" is at ");
}, 60_000);
