// test-tier: 1
// test-seconds: 3
// test-claim: Living looks, pictures and the pack command agree about visible states across worlds.
// test-reason: Seeds four packs through the author's pack reader.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { altText, describePaintingFacts } from "../../client/src/picture-alt.js";
import { buildView, decodeAnswer } from "../../client/src/picture-view.js";
import { decodeOpaqueId } from "../../contracts/src/index.js";
import type { WorldState } from "../../domain/src/index.js";
import { newcomerTurns } from "../../kernel/src/visitor/living-turn.js";
import { runCommand } from "../../simulator/cli/args.js";
import { readPackDirectory } from "../../simulator/cli/pack-source.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { pinVisitorSeed, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";
import { visitorPack } from "../src/visitor-pack.js";

const pack = (name: string) => resolve(import.meta.dirname, "../../../examples/world-packs", name);
function look(
  { state, policy }: Pick<Awaited<ReturnType<typeof visitorPack>>, "state" | "policy">,
  id: string,
) {
  const turn = newcomerTurns(state, policy, id).next().value;
  if (!turn?.ok) throw Error("missing look");
  return decodeAnswer(turn.answer);
}

it("lists the sky and reports a change through a night of rain", async () => {
  const directory = pack("shared-lighthouse");
  const world = await visitorPack(directory);
  const place = "beacon.upper";
  const before = look(world, place);
  expect(before.visibleFacts?.filter((f) => f.fact === "sky")).toEqual([]);
  expect(altText(buildView(before)!)).toMatch(/^You are in Chart gallery\. Ways out:/);
  const hall = "beacon.hall";
  const clear = look(
    {
      state: world.state,
      policy: { ...world.policy, facts: [{ subject: hall, fact: "sky", value: "clear" }] },
    },
    hall,
  );
  expect(clear.visibleFacts).toContainEqual({
    subject: "here",
    fact: "sky",
    value: "clear",
    words: "The sky is open overhead.",
    senses: ["sight"],
  });
  const objectId = decodeOpaqueId("beacon.larder", "ObjectId");
  const growing = look(
    {
      state: {
        ...world.state,
        ecology: {
          perishables: [],
          plants: [
            {
              objectId,
              stage: 1,
              growingMs: 100n,
              wetness: 0,
              wetnessRemainder: 0n,
              integratedAt: world.state.simulationTime,
            },
          ],
        },
      },
      policy: {
        ...world.policy,
        facts: [{ subject: "beacon.hall", fact: "water", value: "shallow" }],
        fastenings: [
          { id: "latch", kind: "latch", on: { entityId: objectId }, withstands: 1, fastened: true },
        ],
        ecology: {
          schemaVersion: 1,
          perishables: [],
          plants: [
            {
              objectId,
              growingLightBands: ["bright"],
              stages: [
                { name: "green", thresholdMs: 0n },
                { name: "ripe", thresholdMs: 100n },
              ],
            },
          ],
        },
      },
    },
    "beacon.hall",
  );
  expect(growing.visibleFacts).toEqual(
    expect.arrayContaining([
      {
        subject: objectId,
        fact: "growth",
        value: "ripe",
        words: "It is at the ripe stage.",
        senses: ["sight"],
      },
      expect.objectContaining({ subject: objectId, fact: "fastening", value: "fastened" }),
      {
        subject: "here",
        fact: "water",
        value: "shallow",
        words: "Shallow water covers the ground here.",
        senses: ["sight"],
      },
    ]),
  );
  const state = {
    ...world.state,
    environment: { ...world.state.environment!, phase: "night", lightBand: "dark" },
    weather: { rainIntensity: 5000 },
  };
  const after = look(
    { state, policy: { ...world.policy, phaseLightWords: { night: "under the stars" } } },
    place,
  );
  expect(after.light).toBe("ambient");
  expect(after.lightWords).toBe("under the stars");
  expect(after.visibleFacts).toEqual([
    {
      subject: "here",
      fact: "light",
      value: "dark",
      words: "You are under the stars.",
      senses: ["sight"],
    },
    { subject: "here", fact: "sky", value: "rain", words: "Rain falls here.", senses: ["sight"] },
  ]);
  const view = buildView(after, before)!;
  expect(view.since?.states).toContain("Chart gallery: Rain falls here.");
  expect(altText(view)).toContain("You are in Chart gallery. Under the stars.");
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  const result = await runCommand(["pack", "visible", "--pack", directory], commands);
  expect(result.result).toMatchObject({
    places: { [place]: { light: ["bright", "dark"], sky: ["rain"] } },
  });

  // Bellwater has no weather cycle, but a weather command can still bring rain.
  const bellwater = pack("bellwater");
  const mouth = "bellwater.mouth";
  const dry = await visitorPack(bellwater);
  const wet = look({ ...dry, state: { ...dry.state, weather: { rainIntensity: 5000 } } }, mouth);
  expect(wet.visibleFacts).toContainEqual({
    subject: "here",
    fact: "sky",
    value: "rain",
    words: "Rain falls here.",
    senses: ["sight"],
  });
  const listed = await runCommand(["pack", "visible", "--pack", bellwater], commands);
  expect(listed.result).toHaveProperty(["places", mouth, "sky"], ["rain"]);
});

it("shows the lamp but keeps a stranger's supplies, hidden things and secrets private", async () => {
  const { policy, state } = await visitorPack(pack("humming-cave"));
  const place = "cave.hut";
  const id = "cave.lantern";
  const owned: WorldState = {
    ...state,
    entities: state.entities.map((e) =>
      e.objectId === id
        ? {
            ...e,
            ownership: {
              owner: { kind: "persona", personaId: decodeOpaqueId("stranger", "WorldPersonaId") },
              by: "claim",
              since: state.simulationTime,
            },
          }
        : e,
    ),
  };
  const seen = look({ policy, state: owned }, place);
  expect(seen.lightLeft).toBeUndefined();
  expect(seen.visibleFacts).toEqual(
    expect.arrayContaining([
      { subject: id, fact: "lit", value: "unlit", words: "It is unlit.", senses: ["sight"] },
      {
        subject: id,
        fact: "owner",
        value: "another",
        words: "It belongs to another player.",
        senses: ["sight"],
      },
    ]),
  );
  expect(JSON.stringify(seen.visibleFacts)).not.toMatch(/stranger|fuel|cave.stone/);
  expect(
    look(
      {
        state,
        policy: {
          ...policy,
          facts: [{ subject: id, fact: "material", value: "gold", secret: true }],
        },
      },
      place,
    ).visibleFacts,
  ).toBeUndefined();
  const shelf = decodeOpaqueId("cave.shelf", "ObjectId");
  const latch = { id: "catch", kind: "latch" as const, on: { entityId: shelf }, withstands: 1 };
  const latched = (fastened: boolean) =>
    look({ state, policy: { ...policy, fastenings: [{ ...latch, fastened }] } }, place);
  const lid = (value: string) => ({
    subject: shelf,
    fact: "lid",
    value,
    words: `It is ${value}.`,
    senses: ["sight"],
  });
  expect(latched(false).visibleFacts).toContainEqual(lid("open"));
  expect(latched(true).visibleFacts).toContainEqual(lid("closed"));
  const barred = look(
    {
      policy,
      state: {
        ...state,
        fastenings: {
          latches: {},
          braces: [],
          bars: [{ targetId: shelf, objectId: id, spaceId: decodeOpaqueId(place, "SpaceId") }],
        },
      },
    },
    place,
  );
  expect(barred.visibleFacts).toContainEqual(lid("closed"));
  const dark = look(
    { state, policy: { ...policy, spaces: policy.spaces.map((s) => ({ ...s, dark: true })) } },
    place,
  );
  expect(dark.visibleFacts).toBeUndefined();
  expect(altText(buildView(seen, dark)!)).toContain("you are no longer in the dark");
  expect(altText(buildView(dark)!)).toContain(", in the dark.");
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  const cave = (await runCommand(["pack", "visible", "--pack", pack("humming-cave")], commands))
    .result;
  expect(cave).toHaveProperty(["things", shelf, "lid"], ["closed"]);
  expect(cave).toMatchObject({ things: { [id]: { lit: ["lit", "unlit"] } } });
});

it("leaves a bare place without a cycle unchanged apart from light", async () => {
  const world = await visitorPack(pack("bellwater"));
  const bare = look(world, "bellwater.mouth");
  expect(bare.light).toBe("ambient");
  expect(bare.visibleFacts).toBeUndefined();
});

it("keeps daylight out of a dark hall lit by a flame", async () => {
  const { state, policy } = await visitorPack(pack("shared-lighthouse"));
  const hall = "beacon.hall";
  const lit = look(
    {
      state: {
        ...state,
        entities: state.entities.map((e) =>
          e.objectId === "beacon.larder" ? { ...e, burning: true as const } : e,
        ),
      },
      policy: {
        ...policy,
        spaces: policy.spaces.map((s) => (s.id === hall ? { ...s, dark: true as const } : s)),
        phaseLightWords: { day: "in the morning sun" },
      },
    },
    hall,
  );
  expect(altText(buildView(lit)!)).toContain(
    "You are in Lighthouse hall. By the light of the Larder.",
  );
  expect(lit.light).toBe("illuminated");
  expect(lit.lightWords).toBeUndefined();
  expect(lit.visibleFacts?.filter((f) => f.fact === "light") ?? []).toEqual([]);
});

it("reads ownership and amount kinds for newcomer scenes", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "visible-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = await readPackDirectory(resolve(import.meta.dirname, "../../../worlds/tallowmere"));
  const manifest = decodeResource(files.manifest, "manifest.json") as Json;
  const path = "policies/behavior.json";
  const behavior = decodeResource(files.resources[path]!, path) as Json;
  const subject = "tallowmere.oak";
  behavior.policy.amounts.pours = [{ id: "syrup", wets: true, burns: false, extinguishes: false }];
  manifest.facts = [
    { subject, fact: "amount", value: 1, status: "confirmed" },
    { subject, fact: "capacity", value: 2, status: "confirmed" },
    { subject, fact: "holds", value: "syrup", status: "confirmed" },
  ];
  behavior.policy.ownership = {
    schemaVersion: 1,
    belongings: [{ objectId: subject, owner: null }],
  };
  const resources = { ...files.resources, [path]: encodeResource(behavior) };
  manifest.policies.find((item: Json) => item.path === path).sha256 = await sha256Hex(
    resources[path],
  );
  await writePack(dir, await pinVisitorSeed({ manifest, resources, dependencyArtifacts: [] }));
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  expect((await runCommand(["pack", "visible", "--pack", dir], commands)).result).toMatchObject({
    things: { [subject]: { holds: ["nothing", "water", "oil", "grain", "syrup"] } },
  });
  const seen = look(await visitorPack(dir), "tallowmere.yard");
  expect(seen.visibleFacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ subject, fact: "holds", value: "syrup", words: "It holds syrup." }),
      expect.objectContaining({ subject, fact: "owner", value: "everyone" }),
      expect.objectContaining({ subject, fact: "count", value: "a few" }),
    ]),
  );
});

it("keeps standing conditions separate from painting changes", async () => {
  const turn = look(await visitorPack(pack("shared-lighthouse")), "beacon.upper");
  const first = describePaintingFacts(buildView(turn)!, undefined).alt;
  expect(first).toContain("Chart gallery: It is day.");
  expect(first).not.toContain("Since your last look");
  expect(describePaintingFacts(buildView(turn, turn)!, undefined).alt).toBe(
    first + " Since your last look: nothing changed.",
  );
});

it("lists a grower's activities and shows only the work in sight", async () => {
  const directory = resolve(import.meta.dirname, "../../../worlds/wickerfold");
  const { state, policy } = await visitorPack(directory);
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  const visible = (await runCommand(["pack", "visible", "--pack", directory], commands)).result;
  const activity = { kind: "clear-plot", words: "clearing a plot" };
  expect(visible).toMatchObject({
    places: { "wick.village": { sky: ["clear", "rain"] } },
    things: { "wick.ansel": { activity: expect.arrayContaining(["clear-plot"]) } },
    activities: { "wick.ansel": expect.arrayContaining([activity]) },
  });
  const atWork = {
    ...state,
    entities: state.entities.map((entity) =>
      entity.objectId === "wick.ansel"
        ? { ...entity, selectedAction: { ...activity, workAct: "plot.clear" } }
        : entity,
    ),
  };
  const facts = look({ policy, state: atWork }, "wick.village").visibleFacts;
  expect(facts).toContainEqual({
    subject: "wick.ansel",
    fact: "activity",
    value: "clear-plot",
    words: "clearing a plot",
    senses: ["sight"],
  });
  const hidden = look(
    {
      policy: {
        ...policy,
        facts: [{ subject: "wick.ansel", fact: "activity", value: "clear-plot", secret: true }],
      },
      state: atWork,
    },
    "wick.village",
  );
  expect(
    hidden.visibleFacts?.filter((f) => f.subject === "wick.ansel" && f.fact === "activity"),
  ).toEqual([]);
});
