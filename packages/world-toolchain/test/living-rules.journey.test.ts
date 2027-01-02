// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 2
// test-claim: Living search and replay run installed rules on physical acts and keep their effects local to each path.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import {
  lighthouseGameSource,
  privateLighthouseSource,
} from "../../simulator/test/fixtures/private-lighthouse.js";
import {
  buildActsWorldSource,
  buildHeldWorldSource,
} from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";
import { playWorld } from "../src/play-world.js";

it("fires held thresholds during living play and replays the winning pickup", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-rules-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const source = await privateLighthouseSource();
  const held = await buildHeldWorldSource();
  source.manifest.rules = held.manifest.rules;
  for (const { path } of held.manifest.rules) source.resources[path] = held.resources[path]!;
  const objectId = "beacon.hammer";
  await writePack(
    cwd,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      maximumPlayers: 1,
      spaces: policy.spaces.map(({ denyEntry: _, ...s }) => ({ ...s, exits: [] })),
      mobility: {
        ...policy.mobility,
        archetypes: policy.mobility!.archetypes.map((a) => ({
          ...a,
          mobility: a.id === "beacon.hammer-kind" ? "world" : "anchored",
        })),
      },
      games: [
        {
          id: "race",
          name: "Race",
          about: "Collect the hammer.",
          players: { min: 1, max: 1 },
          start: { on: "event", type: "weather.changed" },
          endings: [
            {
              id: "rain",
              name: "Rain",
              how: "Take the hammer.",
              says: "Done.",
              result: "win",
              when: { is: "player-holds", thing: objectId },
            },
          ],
        },
      ],
    })),
  );
  const world = await playWorld(cwd);
  if (!world.ok) throw Error(world.error.message);
  const joined = await world.act(world.initial, 1, "visitor.join", {});
  const pickup = { kind: "pickup", objectId };
  const taken = await world.act(joined.position!, 1, "visitor.mobility", { action: pickup });
  expect(taken.position?.document.state.weather.rainIntensity).toBe(2000);
  const dropped = await world.act(taken.position!, 1, "visitor.mobility", {
    action: { kind: "drop", objectId },
  });
  expect(dropped.position?.document.state.weather.rainIntensity).toBe(1000);
  expect(taken.position?.document.state.weather.rainIntensity).toBe(2000);
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected physical steps");
  });
  const options = { "--pack": cwd, "--game": "race" };
  const route = [{ player: 1, ...pickup }];
  expect(
    await commands.get("pack winnability")!.run({ ...options, "--max-positions": "8" }),
  ).toMatchObject({ status: "ok", result: { complete: true, stopped: null, walkthrough: route } });
  expect(
    await commands.get("pack walkthrough")!.run({ ...options, "--steps": JSON.stringify(route) }),
  ).toMatchObject({ status: "ok", result: { ending: "rain" } });
});

it("fires the keeper's sight rule but not the pilot's in the next room", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-sight-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const source = await privateLighthouseSource(true);
  const acts = await buildActsWorldSource();
  source.manifest.rules = acts.manifest.rules;
  for (const { path } of acts.manifest.rules) source.resources[path] = acts.resources[path]!;
  async function lift(pickup: number, fixed = false) {
    await writePack(
      cwd,
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        livingOnly: true,
        actLengths: { pickup },
        ...(fixed && {
          mobility: {
            ...policy.mobility!,
            archetypes: [
              ...policy.mobility!.archetypes,
              { id: "beacon.keeper-kind", mobility: "anchored" as const },
            ],
          },
        }),
      })),
    );
    const world = await playWorld(cwd);
    if (!world.ok) throw Error(world.error.message);
    const joined = await world.act(world.initial, 1, "visitor.join", {});
    const taken = await world.act(joined.position!, 1, "visitor.mobility", {
      action: { kind: "pickup", objectId: "beacon.hammer" },
    });
    const { entities } = taken.position!.document.state;
    const keeper = entities.find(({ objectId }) => objectId === "beacon.master")!;
    return { taken, stands: keeper.pose.coordinates };
  }
  // A brief pickup precedes the keeper's next scheduled work. Ten seconds also reaches the keeper's own
  // step across the room. A pack that lists the keeper's kind as anchored keeps them on their spot.
  // Neither stops the world or the rule.
  for (const [ms, fixed, spot] of [
    [1, false, [10n, 20n]],
    [10000, false, [100n, 100n]],
    [10000, true, [10n, 20n]],
  ] as const) {
    const { taken, stands } = await lift(ms, fixed);
    expect(stands).toEqual(spot);
    expect(taken).not.toHaveProperty("stopped");
    expect(taken.position?.rules?.cooldowns.map((c) => c.ruleId)).toEqual([
      "beacon.master-picked-up",
    ]);
  }
});

it("searches through the gallery to the tower with every trigger installed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-triggers-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const source = await privateLighthouseSource(true);
  const tower = await lighthouseGameSource("tower");
  const held = await buildHeldWorldSource();
  const path = held.manifest.rules[0].path;
  const rule = decodeResource(held.resources[path]!, path) as Json;
  for (const trigger of [
    rule.trigger,
    { kind: "event", eventType: "visitor.move", eventVersion: 1 },
    { kind: "geofence", objectId: "beacon.master", regionId: "hall", transition: "entered" },
    { kind: "schedule", everyMs: 1000n, offsetMs: 0n },
    {
      kind: "perception",
      characterId: "beacon.master",
      sense: "sight",
      eventType: "visitor.mobility",
      aboutId: null,
    },
  ]) {
    const id = `beacon.${trigger.kind}`;
    const path = `rules/${id}.json`;
    const bytes = encodeResource({ ...rule, id, trigger });
    source.resources[path] = bytes;
    source.manifest.rules.push({ id, path, version: 1, sha256: await sha256Hex(bytes) });
  }
  const visitors = "policies/visitors.json";
  await writePack(
    cwd,
    await editVisitorPolicy(source, () => decodeResource(tower.resources[visitors]!, visitors)),
  );
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected physical steps");
  });
  const reply = await commands.get("pack winnability")!.run({
    "--pack": cwd,
    "--game": "climb",
    "--max-positions": "64",
  });
  expect(reply).toMatchObject({
    result: {
      reached: ["tower"],
      walkthrough: [
        { player: 1, kind: "move", exit: "north" },
        { player: 1, kind: "move", exit: "up" },
      ],
    },
  });
});

it("reads the crew's course in a rule and a game condition after the deciding vote", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "course-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const source = await privateLighthouseSource();
  const held = await buildHeldWorldSource();
  const rising = held.manifest.rules[0]!;
  const { path } = rising;
  const rule = decodeResource(held.resources[path]!, path) as Json;
  const bytes = encodeResource({
    ...rule,
    condition: {
      op: "eq",
      left: { op: "setting", settingId: "course" },
      right: { op: "literal", type: "string", value: "mars" },
    },
  });
  source.manifest.rules = [{ ...rising, sha256: await sha256Hex(bytes) }];
  source.resources[path] = bytes;
  await writePack(
    cwd,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      maximumPlayers: 2,
      commons: {
        quorum: 2,
        settings: [
          {
            kind: "choice",
            id: "course",
            name: "Course",
            initial: "moon",
            options: [
              { id: "moon", label: "Moon" },
              { id: "mars", label: "Mars" },
            ],
          },
        ],
      },
      games: [
        {
          id: "flight",
          name: "Flight",
          about: "Choose our course.",
          players: { min: 1, max: 2 },
          start: { on: "world" },
          endings: [
            {
              id: "launched",
              name: "Launched",
              how: "Choose Mars.",
              says: "On our way.",
              result: "win",
              when: { is: "setting", settingId: "course", optionId: "mars" },
            },
          ],
        },
      ],
    })),
  );
  const world = await playWorld(cwd);
  if (!world.ok) throw Error(world.error.message);
  const first = await world.act(world.initial, 1, "visitor.join", {});
  const joined = await world.act(first.position!, 2, "visitor.join", {});
  const proposed = await world.act(joined.position!, 1, "visitor.commons", {
    action: { kind: "propose", settingId: "course", optionId: "mars" },
  });
  expect(proposed.position?.document.state.commons?.settings).toEqual([
    { settingId: "course", optionId: "moon" },
  ]);
  expect(proposed.position?.document.state.games?.ended).toEqual([]);
  const pickup = { action: { kind: "pickup", objectId: "beacon.hammer" } };
  const early = await world.act(proposed.position!, 1, "visitor.mobility", pickup);
  expect(early.position?.document.state.weather.rainIntensity).toBe(0);
  const voted = await world.act(proposed.position!, 2, "visitor.commons", {
    action: { kind: "vote", proposalId: "proposal-1", choice: "yes" },
  });
  expect(voted.position?.document.state.commons?.settings).toEqual([
    { settingId: "course", optionId: "mars" },
  ]);
  expect(voted.position?.document.state.games?.ended.map(({ ending }) => ending)).toEqual([
    "launched",
  ]);
  const after = await world.act(voted.position!, 1, "visitor.mobility", pickup);
  expect(after.position?.document.state.weather.rainIntensity).toBe(2000);
});
