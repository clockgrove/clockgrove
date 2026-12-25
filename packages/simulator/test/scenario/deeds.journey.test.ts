// test-tier: 0
// test-seconds: 4.3
// test-claim: What a character saw or was told someone did, true or not, changes how it answers them
//   and what it chooses, fades by world time, needs no model and replays exactly

import { createHash } from "node:crypto";
import { join } from "node:path";
import { deedIdOf } from "@clockgrove/kernel";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { createSimulatorPackPorts, runScenario } from "../../src/index.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports } from "./harness.js";

type Rec = Record<string, any>;

const KEEPER = "fixture.keeper";
const COMPANION = "fixture.companion";
const DEPENDENT = "fixture.dependent";
const DISH = "fixture.snack-dish";
const PLACE = "fixture.neighborhood";
const VISITOR = "persona.wren";
const NOON = 8_700_000_000n;
const HUNGRY = 8_726_400_001n;
const DAY = 86_400_000n;
const WEEK = 7n * DAY;

let pack: Rec;
let source: Rec;

/** The reference pack, in which the dish is the keeper's and nobody's words are worth less for meeting. */
beforeAll(async () => {
  const loaded = (await loadPack(join(WORLDS_ROOT, "fixture", "reference"))) as Rec;
  const resources = { ...loaded.source.resources };
  const manifest = structuredClone(loaded.source.manifest);
  const put = (path: string, value: unknown, id?: string) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    resources[path] = bytes;
    if (id !== undefined) manifest.policies.push({ id, version: 1, path, sha256 });
    else manifest.policies.find((entry: Rec) => entry.path === path).sha256 = sha256;
  };
  const read = (path: string) => JSON.parse(new TextDecoder().decode(resources[path]));
  const relationship = read("policies/relationship.json");
  relationship.evidence.presence.trust = 0;
  put("policies/relationship.json", relationship);
  const disclosure = read("policies/disclosure.json");
  disclosure.actors[0].withhold = [];
  put("policies/disclosure.json", disclosure);
  put(
    "policies/deeds.json",
    {
      type: "clockgrove.deed-policy",
      schemaVersion: 1,
      belongings: [{ objectId: DISH, ownerId: KEEPER }],
    },
    "fixture.deeds",
  );
  source = { ...loaded.source, manifest, resources };
  const built = await buildWorldPack(source as never, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  pack = built.value.artifact as Rec;
}, 60_000);

afterEach(() => vi.unstubAllGlobals());

async function play(steps: Rec[], untold: Rec[] = []): Promise<{ main: Rec; untold: Rec }> {
  vi.stubGlobal("fetch", () => {
    throw new Error("a model route was called");
  });
  const run = () =>
    runScenario(
      {
        artifact: pack,
        source,
        scenario: {
          kind: "clockgrove.scenario",
          schemaVersion: 1,
          name: "deeds",
          pack: { id: "clockgrove.fixture-hall", version: "1.8.0" },
          steps,
          ...(untold.length === 0 ? {} : { variants: [{ name: "untold", steps: untold }] }),
        },
      },
      ports,
    );
  const [first, second] = [await run(), await run()];
  if (!first.ok || !second.ok) throw new Error(JSON.stringify([first, second], null, 1));
  expect(Buffer.from(first.value.bytes).equals(Buffer.from(second.value.bytes))).toBe(true);
  const decoded = decodeCanonicalBytes(first.value.bytes);
  if (!decoded.ok) throw new Error("the output does not decode");
  const runs = (decoded.value as Rec).runs as Rec[];
  for (const { replay } of runs) expect(replay.matches).toBe(true);
  return Object.fromEntries(runs.map((entry) => [entry.name, entry])) as never;
}

const advance = (key: string, to: bigint): Rec => ({
  kind: "advance",
  key,
  to,
  mode: "fast-forward",
});
const ask = (key: string, from: string): Rec => ({
  kind: "ask",
  key,
  actor: KEEPER,
  question: "Who took my dish?",
  from,
});
const eats = (key: string, consumerId: string): Rec => ({
  kind: "command",
  key,
  type: "resource.consume",
  version: 1,
  payload: { objectId: DISH, kind: "food", quantity: 1, consumerId },
});
const answers = (run: Rec) =>
  Object.fromEntries((run.answers as Rec[]).map(({ step, answer }) => [step, answer]));

const believed = (run: Rec, relation: string) =>
  (run.cognition.beliefs as Rec[]).filter(
    ({ proposition }) => proposition.relation === relation && proposition.object === KEEPER,
  );

it("believes a false story of a visitor, asks them about it, and seeks its food elsewhere", async () => {
  const story = {
    kind: "command",
    key: "story",
    type: "social.tell",
    version: 1,
    via: { actor: COMPANION, capability: "fixture.speak@1" },
    payload: {
      recipientId: KEEPER,
      subjectId: deedIdOf("any-world", "nothing-of-the-kind"),
      relation: "took",
      deed: {
        at: Number(NOON) + 1,
        placeId: PLACE,
        thingId: DISH,
        ownerId: KEEPER,
        doer: { personId: VISITOR },
      },
    },
  };
  const visit = {
    kind: "command",
    key: "visit",
    type: "movement.start",
    version: 1,
    payload: {
      objectId: COMPANION,
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [15000n, 8000n] },
      },
      unitsPerSecond: 1000n,
    },
  };
  const before = [
    advance("noon", NOON),
    eats("meal", KEEPER),
    visit,
    advance("met", NOON + 60_000n),
  ];
  const after = [
    ask("wren", VISITOR),
    { ...ask("how", VISITOR), question: "How do you know?" },
    ask("robin", "persona.robin"),
    advance("hungry", HUNGRY),
  ];
  const { main, untold } = await play(
    [...before, story, ...after, advance("a-week", NOON + 60_000n + WEEK), ask("later", VISITOR)],
    [...before, ...after],
  );

  // The companion is a stranger to the keeper (5000), and testimony is worth 7500 at most.
  expect(believed(main, "took")[0]).toMatchObject({
    confidence: 3750,
    deed: {
      source: "told",
      tellerId: COMPANION,
      doer: { personId: VISITOR, confidence: 3750, source: "told", tellerId: COMPANION },
    },
    provenance: { acquisition: "testimony", epistemic: "hearsay" },
  });
  const TOLD = `${COMPANION} told me`;
  const claim = `${VISITOR} took ${DISH} of ${KEEPER} in ${PLACE} told by ${COMPANION}`;
  const known = `belief ${DISH} relieves-hunger ${KEEPER} (active, confidence 7500)`;
  const told = answers(main);
  expect(told.wren).toContain(
    `First tell me about this, ${VISITOR}. I believe: ${claim} (${TOLD}). I rem`,
  );
  expect(told.robin).toContain(
    `I remember: belief ${claim} (active, confidence 3750) (${TOLD}); ${known}`,
  );
  // Asked how it knows, it gives the source of what it just said, and nothing else.
  expect(told.how).toMatch(new RegExp(`^${RegExp.escape(`${claim}: ${TOLD}. `)}`, "u"));
  const [first, how] = (main.answers as Rec[]).map(({ sources }) => sources);
  expect(how).toEqual(first);
  expect(first[0]).toMatchObject({ claim, words: TOLD, how: { way: "told", tellerId: COMPANION } });
  expect(answers(untold).wren).toContain(`I remember: ${known}`);
  expect(answers(untold).wren).not.toContain(VISITOR);
  // A week of the world fades what it holds against them, and it answers as it would anyone.
  expect(told.later).toMatch(/^I remember: /u);

  // Its next meal: the dish it ate from, unless it believes the dish is gone.
  const sought = ({ decisions }: Rec) =>
    (decisions as Rec[])
      .map(({ decision }) => decision)
      .find(
        ({ objectId, selectedAction, simulationTime }) =>
          objectId === KEEPER &&
          selectedAction.kind === "seek-food" &&
          simulationTime > NOON + 60_000n,
      )?.selectedAction.targetObjectId;
  expect({ told: sought(main), untold: sought(untold) }).toEqual({
    told: "fixture.trash-can",
    untold: DISH,
  });
}, 60_000);

it("sees a theft and refuses the thief until the clock, not the asking, softens it", async () => {
  const { main } = await play([
    advance("noon", NOON),
    eats("theft", DEPENDENT),
    ask("once", DEPENDENT),
    ask("twice", DEPENDENT),
    ask("thrice", DEPENDENT),
    advance("two-days", NOON + 2n * DAY),
    ask("later", DEPENDENT),
  ]);
  expect(believed(main, "took")[0]).toMatchObject({
    confidence: 9000,
    deed: { source: "seen", part: true, doer: { personId: DEPENDENT, confidence: 9000 } },
  });
  const { once, twice, thrice, later } = answers(main);
  expect(once).toBe(
    `I will not help you, ${DEPENDENT}. I believe: ${DEPENDENT} took some of ${DISH} of ${KEEPER} in ${PLACE} seen (I saw it).`,
  );
  expect([twice, thrice]).toEqual([once, once]);
  expect(later).toContain(`First tell me about this, ${DEPENDENT}.`);
}, 60_000);
