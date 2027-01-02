import { MAX_CONVERSATION_TEXT_OCTETS } from "@clockgrove/contracts";
import { MAX_GAME_POINTS, visitorNameKey } from "@clockgrove/domain";
import {
  encodeResource,
  NAMED_RANDOM_ALGORITHM,
  VISITOR_POLICY_TYPE,
} from "@clockgrove/world-pack-sdk";
import type { NamedBrief } from "./commands/brief.js";
import { ports } from "./ports.js";

export const PLAYER = "brief.player";
export const SPACE = "brief.map";
export const FRAME = "brief.frame";
export const BRIEF_DECISION_INTERVAL_MS = 60000n;
export const actorId = (index: number) => `brief.actor-${index + 1}`;
export const landmarkId = (index: number) => `brief.landmark-${index + 1}`;
const component = (type: string, state: unknown) => ({ type, version: 1, state });
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function briefTalkLine(text: string, fallback = "..."): string {
  let line = "";
  const encoder = new TextEncoder();
  // Talk persists at most 1024 UTF-8 octets per reply.
  for (const character of text) {
    if (encoder.encode(line + character).length > MAX_CONVERSATION_TEXT_OCTETS) break;
    line += character;
  }
  return line.trim() || (fallback === "..." ? fallback : briefTalkLine(fallback));
}

function personalityChunks(words: string) {
  const chunks: string[] = [];
  let chunk = "";
  // Component names use at most 512 UTF-16 code units.
  for (const character of words.trim()) {
    if (chunk.length + character.length > 512) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function personality(words: string) {
  const traits = [
    ...new Set(
      personalityChunks(words)
        .map((word) => word.trim())
        .filter(Boolean),
    ),
  ]
    .sort(compare)
    .slice(0, 10_000);
  return component("clockgrove.personality", {
    traits,
    preferences: [],
    aversions: [],
    communicationStyle: personalityChunks(words)[0]?.trim() || "neutral",
  });
}

/** Mild daylight and baseline health rules for generated worlds. */
export const briefWellbeing = {
  environment: {
    schemaVersion: 1,
    dayLengthMs: 86400000n,
    discomfortThreshold: 6000,
    wetThreshold: 3000,
    phases: [{ name: "day", lightBand: "bright", startMs: 0n, drying: true, morning: true }],
    weatherSegments: [{ durationMs: 86400000n, rainIntensity: 0, temperatureBand: "mild" }],
  },
  wellbeing: {
    schemaVersion: 1,
    criticalHealth: 1,
    healthLossPerInterval: 0,
    healthRecoveryPerInterval: 0,
    thirstPerInterval: 0,
    urgentHunger: 10000,
    urgentThirst: 10000,
  },
};

/** What a game tells its players holds at most 512 UTF-16 code units. */
const told = (words: string) => personalityChunks(words)[0]?.trim() ?? "";

/** An ID's words with a capital, as in "Tide table" for `beacon.tide-table`. */
function readable(id: string) {
  const words = id.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The map, its things and, where the quest cues or wakes any, a game of examining them. */
function visitorPolicy(brief: NamedBrief) {
  const name = brief.name.trim() || "World";
  const about = brief.pitch.trim() || name;
  const places = (brief.places ?? [{ name, description: about }]).map((place, index) => ({
    id: index === 0 ? SPACE : `${SPACE}-${index + 1}`,
    name: place.name.trim(),
    description: place.description.trim(),
  }));
  const spaces = places.map((place, index) => ({
    ...place,
    exits: [places[index - 1], places[index + 1]].flatMap((neighbor) =>
      neighbor ? [{ name: neighbor.name, to: neighbor.id }] : [],
    ),
  }));
  const taken = new Set(places.map((place) => visitorNameKey(place.name)));
  // Names that differ only as a visitor would type them alike are refused, so each is distinct.
  const named = (id: string, kind: string) => {
    const base = readable(id) || id.trim() || kind;
    const last = readable(id.split(".").at(-1)!);
    for (let count = 0; ; count++) {
      const choice = [last || base, base][count] ?? `${base} ${count}`;
      const key = visitorNameKey(choice);
      if (taken.has(key)) continue;
      taken.add(key);
      return choice;
    }
  };
  const things = new Map<string, string>();
  const entity = (thing: { id: string; sentence: string }, id: string, kind: string) => {
    things.set(thing.id, id);
    const label = named(thing.id, kind);
    return {
      id,
      name: label,
      ...(kind === "Resident" ? { proper: true } : { article: "the" }),
      description: thing.sentence.trim() || `${label} is here.`,
    };
  };
  const entities = [
    ...brief.actors.map((entry, index) => entity(entry, actorId(index), "Resident")),
    ...brief.landmarks.map((entry, index) => entity(entry, landmarkId(index), "Landmark")),
  ];
  const points = [...new Set(brief.quest.flatMap(({ cues, wakes }) => [...cues, ...wakes]))]
    .slice(0, MAX_GAME_POINTS)
    .map((id) => things.get(id)!)
    .map((thing) => ({ id: thing, when: { is: "acted", act: "examine", thing }, worth: 1 }));
  const chapters = brief.quest.map(({ when }) => when.trim()).filter(Boolean);
  return {
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    livingOnly: true,
    sharedGuests: true,
    entrySpaceId: SPACE,
    spaces,
    entities,
    ...(points.length && {
      maximumPlayers: 1,
      games: [
        {
          id: "quest",
          name: told(name),
          about: told(about),
          space: SPACE,
          players: { min: 1, max: 1 },
          start: { on: "world" },
          score: { name: "Points", points, maximum: points.length },
          endings: [
            {
              id: "complete",
              name: "Quest complete",
              how: told(chapters.join(" ")) || told(about),
              says: told(chapters.at(-1) ?? "") || "The quest is complete.",
              result: "win",
              when: { is: "score", atLeast: points.length },
            },
          ],
        },
      ],
    }),
  };
}

export async function briefPack(brief: NamedBrief) {
  const dimensions = brief.view.dimension === "2d" ? 2 : 3;
  const origin = Array<bigint>(dimensions).fill(0n);
  const resources: Record<string, Uint8Array> = {};
  const collections: Record<string, { id: string; version: number; path: string }[]> = {};
  const add = (collection: string, id: string, value: unknown) => {
    const entries = (collections[collection] ??= []);
    const path = `${collection}/${entries.length + 1}.json`;
    const bytes = encodeResource(value);
    resources[path] = bytes;
    entries.push({ id, version: 1, path });
  };
  const needs = component("clockgrove.actor", {
    integratedAt: 0n,
    meters: [],
  });
  const mobile = {
    "clockgrove.actor": needs,
    "clockgrove.conversation-mode": component("clockgrove.conversation-mode", {
      mode: "cognitive",
      scriptedLines: ["..."],
    }),
  };
  add("archetypes", "brief.mobile", {
    id: "brief.mobile",
    version: 1,
    traits: [],
    components: mobile,
  });
  add("archetypes", "brief.object", {
    id: "brief.object",
    version: 1,
    traits: [],
    components: {
      "clockgrove.conversation-mode": component("clockgrove.conversation-mode", {
        mode: "interpreted",
        scriptedLines: ["..."],
      }),
      "clockgrove.resource": component("clockgrove.resource", { kind: "food", quantity: 0 }),
    },
  });
  const placement = (coordinates: readonly number[] | readonly bigint[]) => ({
    space: { id: SPACE, version: 1 },
    coordinates: coordinates.map(BigInt),
  });
  const actor = (
    id: string,
    words: string,
    coordinates: readonly number[] | readonly bigint[],
    stationary = false,
  ) => ({
    id,
    archetype: { id: stationary ? "brief.object" : "brief.mobile", version: 1 },
    traits: [],
    overrides: [personality(words)],
    capabilities: [{ id: "brief.inspect", version: 1 }],
    placement: placement(coordinates),
  });
  const encounters = brief.confrontations?.length ? brief.confrontations : undefined;
  const player = actor(PLAYER, "", origin);
  if (encounters)
    player.capabilities.push(
      { id: "brief.confront", version: 1 },
      { id: "brief.travel", version: 1 },
    );
  add("actors", PLAYER, player);
  for (const [index, entry] of brief.actors.entries())
    add("actors", actorId(index), {
      ...actor(actorId(index), entry.personality, origin),
      capabilities: [
        { id: "brief.inspect", version: 1 },
        ...(encounters?.some((encounter) => encounter.resident === entry.id)
          ? [{ id: "brief.travel", version: 1 }]
          : []),
      ],
      overrides: [
        personality(entry.personality),
        component("clockgrove.conversation-mode", {
          mode: "cognitive",
          scriptedLines: [
            briefTalkLine(entry.sentence || entry.personality, entry.id),
            ...brief.quest
              .filter((chapter) => chapter.wakes.includes(entry.id))
              .map((chapter) => briefTalkLine(chapter.when, entry.id)),
          ],
        }),
      ],
    });
  for (const [index, entry] of brief.landmarks.entries())
    add("actors", landmarkId(index), actor(landmarkId(index), "", entry.at ?? origin, true));
  if (brief.landmarks.length === 0)
    add("actors", "brief.guide", actor("brief.guide", "", origin, true));
  const visitors = visitorPolicy(brief);
  for (const [index, { id }] of visitors.spaces.entries())
    add("spaces", id, {
      id,
      version: 1,
      frame: {
        frameId: index === 0 ? FRAME : `${FRAME}-${index + 1}`,
        version: 1,
        dimensions,
        unit: { name: "meter", fractionalDigits: 0 },
        axes: {
          axes: [
            { name: "x", positiveDirection: "east" },
            { name: "y", positiveDirection: "north" },
            ...(dimensions === 3 ? [{ name: "z", positiveDirection: "up" }] : []),
          ],
        },
        origin,
        gravity: { kind: "constant-vector", vector: origin },
      },
      regions: [],
      anchorGraph: null,
    });
  add("policies", "brief.clock", {
    type: "clockgrove.clock-policy",
    // Time still runs on its own unless whoever starts a private world picks play.
    time: "either",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: BRIEF_DECISION_INTERVAL_MS,
  });
  add("policies", "brief.behavior", {
    type: "clockgrove.world-behavior-policy",
    policy: {
      schemaVersion: 1,
      version: "brief-1",
      ...(encounters
        ? {
            confrontations: encounters.map((entry) => {
              const destination = (id: string) =>
                landmarkId(brief.landmarks.findIndex((item) => item.id === id));
              const outcome = (value: typeof entry.outcomes.win) => ({
                ...value,
                playerTo: destination(value.playerTo),
                residentTo: destination(value.residentTo),
              });
              return {
                id: entry.id,
                kind: entry.kind,
                playerId: PLAYER,
                residentId: actorId(brief.actors.findIndex((item) => item.id === entry.resident)),
                at: destination(entry.at),
                tell: entry.tell,
                outcomes: { win: outcome(entry.outcomes.win), lose: outcome(entry.outcomes.lose) },
              };
            }),
          }
        : {}),
      decisionIntervalMs: BRIEF_DECISION_INTERVAL_MS,
      hungerPerInterval: 0,
      wetnessPerInterval: 0,
      dryingPerInterval: 0,
      ...briefWellbeing,
      utility: {
        schemaVersion: 1,
        scorer: "clockgrove.routine-utility",
        scorerVersion: 1,
        biteQuantity: 1,
        expectationWeight: 0,
        perceptionRange: 0n,
        travelWeight: 0,
        unitsPerSecond: 1000n,
      },
    },
  });
  add("policies", "brief.visitors", visitors);
  if (encounters)
    add("policies", "brief.perception", {
      type: "clockgrove.perception-policy",
      schemaVersion: 1,
      actors: [
        ...new Set(
          encounters.map((entry) =>
            actorId(brief.actors.findIndex((item) => item.id === entry.resident)),
          ),
        ),
      ].sort(compare),
      modality: "sight",
      modalities: {},
      policy: {
        version: 3,
        modalities: [{ modality: "sight", range: 0 }],
        access: [],
        attention: [],
        occlusions: [],
        subscribers: [],
        viewers: [],
      },
    });
  add("policies", "brief.crisis-referral", {
    type: "clockgrove.crisis-referral-policy",
    version: "us-1",
    text: "You don’t have to face this alone. If you’re in immediate danger, call your local emergency services now.",
    resource: "In the United States, call or text 988 for the Suicide & Crisis Lifeline.",
    steering:
      "Respond with empathy. Encourage real-world support and avoid describing methods of self-harm.",
  });
  add("cognitiveSeeds", "brief.memory", {
    type: "clockgrove.scripted-cognition",
    schemaVersion: 1,
    entries: [
      {
        actorId: PLAYER,
        effectiveAt: 0n,
        kind: "memory",
        ref: "scripted:brief-origin",
        targetObjectId: brief.landmarks.length ? landmarkId(0) : "brief.guide",
        value: 0,
      },
    ],
  });
  add("rules", "brief.cue", {
    id: "brief.cue",
    version: 1,
    schemaVersion: 1,
    trigger: { kind: "schedule", everyMs: 60000n, offsetMs: 0n },
    condition: null,
    bindings: [],
    budget: { cooldownMs: 60000n, maxDepth: 1, maxFanout: 1 },
    intents: [
      {
        commandType: "world.weather.set",
        commandVersion: 2,
        payload: { rainIntensity: { op: "literal", type: "integer", value: 0n } },
      },
    ],
  });
  const manifest = {
    schemaVersion: 2,
    id: `brief.${(await ports.sha256(encodeResource(brief))).slice(0, 24)}`,
    version: "1.0.0",
    engineCompatibility: ">=1.0.0 <2.0.0",
    dependencies: [],
    components: [
      "clockgrove.actor",
      "clockgrove.personality",
      "clockgrove.conversation-mode",
      "clockgrove.resource",
    ].map((type) => ({ type, version: 1 })),
    archetypes: collections.archetypes ?? [],
    traits: [],
    actors: collections.actors ?? [],
    spaces: collections.spaces ?? [],
    policies: collections.policies ?? [],
    cognitiveSeeds: collections.cognitiveSeeds ?? [],
    rules: collections.rules ?? [],
    capabilities: [
      ...(encounters
        ? [
            {
              id: "brief.travel",
              version: 1,
              kind: "influence",
              commands: [{ type: "movement.start", version: 1, actorField: "objectId" }],
            },
            {
              id: "brief.confront",
              version: 1,
              kind: "influence",
              commands: [
                { type: "confrontation.start", version: 1 },
                { type: "confrontation.act", version: 1 },
              ],
            },
          ]
        : []),
      {
        id: "brief.inspect",
        version: 1,
        kind: "interpreted-perspective",
        commands: [],
      },
    ],
    assets: [],
    migrations: [],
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
    seedCommands: [
      {
        key: "brief.calm",
        type: "world.weather.set",
        version: 2,
        payload: { schemaVersion: 2, rainIntensity: 0 },
      },
    ],
  };
  return { manifest, resources, dependencyArtifacts: [] };
}
