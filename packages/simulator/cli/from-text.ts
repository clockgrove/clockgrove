import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  BEHAVIOR_POLICY_TYPE,
  buildWorldPack,
  decodeResource,
  encodeResource,
  NAMED_RANDOM_ALGORITHM,
  parseVisitorPolicy,
  WorldPackError,
} from "@clockgrove/world-pack-sdk";
import { previewSeedProjection } from "../src/genesis.js";
import { runScenario } from "../src/scenario/index.js";
import { type CommandSpec, optionValue } from "./args.js";
import { BRIEF_DECISION_INTERVAL_MS, briefWellbeing } from "./brief-pack.js";
import { failed, usage } from "./envelope.js";
import { isFileSystemError, pathExists, readBytes } from "./input.js";
import { packPorts, ports } from "./ports.js";
import { readingOption } from "./reading.js";
import { referenceBytes, scenarioReference } from "./reference.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Files = Readonly<Record<string, Uint8Array>>;

function writeFiles(directory: string, files: Files) {
  for (const [path, data] of Object.entries(files)) {
    const file = join(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { flag: "wx" });
  }
}

/**
 * Saves a finished pack at `out`, a new path, or leaves nothing behind: neither part of the pack
 * nor a parent directory made for it. Synchronous, so no signal handler runs halfway.
 */
export function savePack(out: string, files: Files): void {
  const parent = dirname(resolve(out));
  const made: string[] = [];
  for (let path = parent; !existsSync(path); path = dirname(path)) made.push(path);
  let staging: string | undefined;
  try {
    mkdirSync(parent, { recursive: true });
    staging = mkdtempSync(join(parent, ".pack-"));
    writeFiles(staging, files);
    renameSync(staging, out);
  } catch (error) {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    for (const path of made)
      try {
        rmdirSync(path);
      } catch {
        // Never made, or already in use by someone else.
      }
    throw error;
  }
}

async function textSource(value: unknown) {
  const known = ["id", "policy", "placements", "presentation", "economy", "facts"];
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    Object.keys(value).some((key) => !known.includes(key))
  )
    throw new WorldPackError(
      "invalid-input",
      "--brief",
      "expected id, policy, placements, presentation and optionally economy and facts",
    );
  const { id, placements, presentation, economy = {}, facts } = value;
  if (
    !record(economy) ||
    Object.keys(economy).some((key) => !["kinds", "amounts", "shops", "trading"].includes(key)) ||
    !record(economy.amounts ?? {})
  )
    throw new WorldPackError(
      "invalid-input",
      "economy",
      "expected kinds, amounts by entity and optionally shops and trading",
    );
  const amounts = new Map(Object.entries((economy.amounts ?? {}) as Record<string, unknown>));
  if (
    !record(presentation) ||
    Object.keys(presentation).length !== 2 ||
    typeof presentation.voice !== "string" ||
    !presentation.voice.trim() ||
    !Array.isArray(presentation.media) ||
    !presentation.media.includes("text") ||
    presentation.media.some((item) => !["text", "image", "audio"].includes(item))
  )
    throw new WorldPackError(
      "invalid-input",
      "presentation",
      "provide voice and media including text and optionally image or audio",
    );

  if (!record(value.policy))
    throw new WorldPackError("invalid-input", "policy", "expected a visitor policy");
  if ("game" in value.policy)
    throw new WorldPackError(
      "INVALID_POLICY",
      "policy.game",
      "Replace game with games[].endings for wins and games[].score.points for points.",
    );
  const visitor = {
    livingOnly: true,
    sharedGuests: true,
    maximumPlayers: 1,
    ...value.policy,
    presentation,
  };
  const policy = parseVisitorPolicy(visitor, "policy");
  const game = policy.games?.[0];
  if (
    !policy.livingOnly ||
    !policy.sharedGuests ||
    policy.games?.length !== 1 ||
    !game ||
    policy.maximumPlayers !== game.players.max ||
    game.start.on !== (game.players.max === 1 ? "world" : "players") ||
    !game.score?.points?.length
  )
    throw new WorldPackError(
      "INVALID_POLICY",
      "policy.games",
      "Declare one game with games[].endings and games[].score.points. A solo game starts on world, one for several players on players. Set maximumPlayers to its players.max, and keep livingOnly and sharedGuests true.",
    );
  const places = new Set(policy.spaces.map((space) => space.id));
  if (!record(placements) || Object.keys(placements).length !== policy.entities.length)
    throw new WorldPackError("invalid-input", "placements", "place each entity exactly once");

  for (const entity of amounts.keys())
    if (!policy.entities.some((item) => item.id === entity))
      throw new WorldPackError("invalid-input", `economy.amounts.${entity}`, "expected an entity");

  const resources: Record<string, Uint8Array> = {};
  async function add(path: string, id: string, data: unknown) {
    const bytes = encodeResource(data);
    resources[path] = bytes;
    return { id, version: 1, path, sha256: await ports.sha256(bytes) };
  }

  const actors = [];
  const archetypes = [];
  const spaces = [];
  const components = new Map<string, { type: string; version: number }>();
  function component(type: string, state: unknown) {
    const entry = { type, version: 1 };
    components.set(type, entry);
    return { [type]: { ...entry, state } };
  }
  const mobility = new Map(policy.mobility?.archetypes.map((a) => [a.id, a.mobility]));
  for (const [index, { id, manner, toolUses, targetUses }] of policy.entities.entries()) {
    const place = placements[id];
    if (typeof place !== "string" || !places.has(place))
      throw new WorldPackError("invalid-input", `placements.${id}`, "expected a listed space ID");
    const archetype = { id: `${id}-kind`, version: 1 };
    const movable = (mobility.get(archetype.id) ?? "anchored") !== "anchored";
    archetypes.push(
      await add(`archetypes/${index}.json`, archetype.id, {
        ...archetype,
        traits: [],
        components: {
          ...(manner &&
            component("clockgrove.conversation-mode", {
              mode: "interpreted",
              scriptedLines: ["..."],
            })),
          ...(movable &&
            !manner &&
            component("clockgrove.containment", { kind: "object", capacity: 1 })),
          ...(amounts.has(id) && component("clockgrove.resource", amounts.get(id))),
          // Text props use a nonbreaking, middle-weight body for ordinary tool interactions.
          ...((toolUses || targetUses) &&
            component("clockgrove.physics", {
              movable,
              mass: 500,
              material: "wood",
              breakable: false,
              shape: "box",
            })),
        },
      }),
    );
    actors.push(
      await add(`actors/${index}.json`, id, {
        id,
        archetype,
        traits: [],
        capabilities: [],
        overrides: [],
        placement: { space: { id: place, version: 1 }, coordinates: [0n, 0n] },
      }),
    );
  }
  for (const [index, { id }] of policy.spaces.entries()) {
    spaces.push(
      await add(`spaces/${index}.json`, id, {
        id,
        version: 1,
        regions: [],
        anchorGraph: null,
        frame: {
          frameId: `text.frame-${index}`,
          version: 1,
          dimensions: 2,
          unit: { name: "meter", fractionalDigits: 0 },
          axes: {
            axes: [
              { name: "x", positiveDirection: "east" },
              { name: "y", positiveDirection: "north" },
            ],
          },
          origin: [0n, 0n],
          gravity: { kind: "constant-vector", vector: [0n, 0n] },
        },
      }),
    );
  }
  const policies = [
    await add("policies/clock.json", "text.clock", {
      type: "clockgrove.clock-policy",
      time: "play",
      epoch: 0n,
      wallEpoch: "2026-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: BRIEF_DECISION_INTERVAL_MS,
    }),
    // Match the baseline needs rates and weights of generated worlds.
    await add("policies/behavior.json", "text.behavior", {
      type: BEHAVIOR_POLICY_TYPE,
      policy: {
        schemaVersion: 1,
        version: "text-1",
        decisionIntervalMs: BRIEF_DECISION_INTERVAL_MS,
        hungerPerInterval: 100,
        wetnessPerInterval: 100,
        dryingPerInterval: 100,
        hungerWeight: 5000,
        shelterWeight: 5000,
        ...(policy.playerNeeds && briefWellbeing),
        ...(economy.kinds !== undefined && { amounts: { schemaVersion: 1, kinds: economy.kinds } }),
        ...(economy.shops !== undefined && { shops: economy.shops }),
        ...(economy.trading !== undefined && { trading: economy.trading }),
      },
    }),
    await add("policies/visitors.json", "text.visitors", visitor),
  ];
  const manifest = {
    id,
    schemaVersion: 2,
    version: "1.0.0",
    engineCompatibility: ">=1.0.0 <2.0.0",
    actors,
    archetypes,
    spaces,
    policies,
    dependencies: [],
    components: [...components.values()],
    traits: [],
    cognitiveSeeds: [],
    rules: [],
    capabilities: [],
    assets: [],
    migrations: [],
    seedCommands: [],
    ...(facts !== undefined && { facts }),
    // Use the same pinned starting stream as the visual brief generator.
    randomStreams: [
      {
        name: "weather",
        algorithm: NAMED_RANDOM_ALGORITHM,
        algorithmVersion: 1,
        seed: "brief-1",
        state: [-1, 5, -6, 7],
        draws: 0,
      },
    ],
    expectedSeedProjectionHash: "0".repeat(64),
  };
  return {
    gameId: game.id,
    source: { manifest, resources, dependencyArtifacts: [] },
    presentation,
  };
}

export const fromText = (check: CommandSpec["run"]): CommandSpec => ({
  options: ["--brief", "--out"],
  optional: ["--search"],
  run: (options) =>
    readingOption("--brief", async () => {
      const search = options["--search"];
      if (search !== undefined && search !== "win")
        return usage("MALFORMED_VALUE", "--search", "use win to find one winning route");
      const out = optionValue(options, "--out");
      const exists = () => usage("OUT_EXISTS", "--out", "the output path already exists");
      if (await pathExists(out)) return exists();
      const bytes = await readBytes(optionValue(options, "--brief"));
      let staging: string | undefined;
      const discard = () => staging && rmSync(staging, { recursive: true, force: true });
      const interrupted = (signal: NodeJS.Signals) => {
        discard();
        process.exit(128 + constants.signals[signal]);
      };
      try {
        const { gameId, source, presentation } = await textSource(decodeResource(bytes, "--brief"));
        const preview = await previewSeedProjection(source, ports);
        if (!preview.ok) return failed(preview.error);
        source.manifest.expectedSeedProjectionHash = preview.value.actual;
        const built = await buildWorldPack(source, packPorts);
        if (!built.ok) return failed(built.error);
        const { id, version } = source.manifest;
        const scenario = {
          kind: "clockgrove.scenario",
          schemaVersion: 1,
          name: "opening",
          pack: { id, version },
          // Check genesis before the first player enters.
          steps: [],
          assertions: [
            {
              id: "opening-epoch",
              kind: "path",
              run: "main",
              path: ["finalState", "simulationTime"],
              operator: "eq",
              value: 0n,
            },
          ],
        };
        const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
        if (!run.ok) return failed(run.error);
        if (run.value.bundle.assertions.some((assertion) => assertion.passed !== true))
          return failed({
            code: "ASSERTION_FAILED",
            path: "scenario.assertions",
            message: "the opening clock did not start at the pack epoch",
          });
        const files = {
          "manifest.json": encodeResource(source.manifest),
          "presentation.json": encodeResource(presentation),
          "scenarios/opening.json": encodeResource(scenario),
          "goldens/opening.json": referenceBytes(scenarioReference(run.value.bytes)),
          ...Object.fromEntries(
            Object.entries(source.resources).map(([path, bytes]) => [`resources/${path}`, bytes]),
          ),
        };
        // The draft's hidden words are in these files, so no interruption may leave them behind.
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, interrupted);
        staging = mkdtempSync(join(tmpdir(), "clockgrove-text-"));
        writeFiles(staging, files);
        const checked = await check({
          "--pack": staging,
          "--game": gameId,
          ...(search && { "--search": search }),
        });
        if (checked.status !== "ok") return checked;
        if (await pathExists(out)) return exists();
        savePack(out, files);
        return checked;
      } catch (error) {
        if (error instanceof WorldPackError) return failed(error);
        if (isFileSystemError(error))
          return usage("OUT_UNWRITABLE", "--out", "the output directory cannot be created");
        throw error;
      } finally {
        discard();
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, interrupted);
      }
    }),
});
