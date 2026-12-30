// test-tier: 1
// test-seconds: 3
// test-claim: Living looks, pictures and the pack command agree about visible states across worlds.
// test-reason: Seeds three packs through the author's pack reader.
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { altText } from "../../client/src/picture-alt.js";
import { buildView, decodeAnswer } from "../../client/src/picture-view.js";
import { decodeOpaqueId } from "../../contracts/src/index.js";
import type { WorldState } from "../../domain/src/index.js";
import { newcomerTurns } from "../../kernel/src/visitor/living-turn.js";
import { runCommand } from "../../simulator/cli/args.js";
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
        facts: [{ subject: "beacon.hall", fact: "water", status: "confirmed", value: "shallow" }],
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
  expect(altText(view)).toContain("You are in Chart gallery, under the stars.");
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  const result = await runCommand(["pack", "visible", "--pack", directory], commands);
  expect(result.result).toMatchObject({
    places: { [place]: { light: ["bright", "dark"], sky: ["clear", "rain"] } },
  });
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
          facts: [
            { subject: id, fact: "material", status: "confirmed", value: "gold", secret: true },
          ],
        },
      },
      place,
    ).visibleFacts,
  ).toEqual([
    { subject: "cave.shelf", fact: "lid", value: "open", words: "It is open.", senses: ["sight"] },
  ]);
  expect(
    look(
      { state, policy: { ...policy, spaces: policy.spaces.map((s) => ({ ...s, dark: true })) } },
      place,
    ).visibleFacts,
  ).toBeUndefined();
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  expect(
    (await runCommand(["pack", "visible", "--pack", pack("humming-cave")], commands)).result,
  ).toMatchObject({ things: { [id]: { lit: ["lit", "unlit"] } } });
});

it("leaves a bare place without a cycle unchanged apart from light", async () => {
  const world = await visitorPack(pack("bellwater"));
  const bare = look(world, "bellwater.mouth");
  expect(bare.light).toBe("ambient");
  expect(bare.visibleFacts).toBeUndefined();
});
