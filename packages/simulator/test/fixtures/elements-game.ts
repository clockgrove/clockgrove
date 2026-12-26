import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type GameAnswer,
  type GameEvent,
  type GameIssuer,
  previewSeedProjection,
  seedGenesis,
} from "../../src/index.js";
import { sha256Hex } from "./lamp-hall.js";
import { lighthouseSource } from "./winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const id = (name: string) => decodeOpaqueId(`beacon.${name}`, "ObjectId");
// The lighthouse's things, renamed for what this journey makes of them.
const NAMES: Record<string, string> = {
  "beacon.hammer": "Lantern",
  "beacon.axe-01": "Rag",
  "beacon.glass": "Jug",
  "beacon.cistern": "Bucket",
  "beacon.larder": "Seal",
  "beacon.chair": "Stool",
  "beacon.chest": "Crate",
};
export const [lantern, rag, jug, bucket, seal, stool, crate, desk] = [
  "hammer",
  "axe-01",
  "glass",
  "cistern",
  "larder",
  "chair",
  "chest",
  "desk",
].map(id) as [ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId];

export type Fact = [
  subject: string,
  fact: string,
  value: PlainFactRecord["value"],
  status?: "sealed",
];

// The element class the author confirmed for each material these journeys use; "moss" has none.
const CLASSES = {
  beeswax: "wax",
  brass: "hard",
  clay: "hard",
  glass: "hard",
  hemp: "cloth",
  linen: "cloth",
  oak: "wood",
  pine: "wood",
  straw: "tinder",
  tin: "hard",
};

/** The lighthouse with these plain facts, `game` rules and names, its hammer a lantern. */
export async function elementSource(
  facts: readonly Fact[],
  game: {
    fire?: unknown;
    visitors?: { maximum: number };
    structure?: unknown;
    skillTests?: unknown;
  } = {},
  names: Record<string, string> = {},
) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => ({
      ...entity,
      ...((names[entity.id] ?? NAMES[entity.id]) && { name: names[entity.id] ?? NAMES[entity.id] }),
      ...(entity.id === "beacon.hammer" && { light: true }),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes,
        ...["glass"].map((kind) => ({
          id: `beacon.${kind}-kind`,
          mobility: "world",
        })),
      ],
    },
    game,
  }));
  source.manifest.facts = facts
    .map(([subject, fact, value, status]) => ({
      subject: subject === "visitor" ? subject : `beacon.${subject}`,
      fact,
      status: status ?? "confirmed",
      value,
    }))
    .sort((a, b) =>
      a.subject === b.subject ? (a.fact < b.fact ? -1 : 1) : a.subject < b.subject ? -1 : 1,
    );
  source.manifest.elementClasses = Object.entries(CLASSES).map(([material, name]) => ({
    material,
    status: "confirmed",
    class: name,
  }));
  const seed = await previewSeedProjection(source, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  source.manifest.expectedSeedProjectionHash = seed.value.actual;
  return source;
}

interface Played {
  readonly world: ReturnType<typeof createPrivateGameWorld>;
  readonly issuer: GameIssuer;
  readonly session: ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>;
  /** An act that must be accepted. */
  readonly act: (action: GameAction) => GameAnswer;
  readonly journal: () => readonly GameEvent[];
  /** What the last action's journal entry recorded as appearing, moving or leaving. */
  readonly matter: () => Extract<GameEvent, { kind: "action" }>["matter"];
}

/** A game of `elementSource`, started. */
export async function play(...told: Parameters<typeof elementSource>): Promise<Played> {
  const source = await elementSource(...told);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: {
        ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
        spaceDefinitions: validated.value.spaces,
        ...(validated.value.facts ? { facts: validated.value.facts } : {}),
        elementClasses: validated.value.elementClasses!,
      },
    },
    issuer,
  );
  const session = world.start(issuer);
  const act = (action: GameAction) => {
    const answer = session.act(action);
    expect(answer.refusal).toBeUndefined();
    return answer;
  };
  const journal = () => session.snapshot().journal;
  const matter = () => {
    const last = journal().findLast((entry) => entry.kind === "action");
    return last?.kind === "action" ? last.matter : undefined;
  };
  return { world, issuer, session, act, journal, matter };
}

/** The states an answer tells of one thing: wetness, heat and contents, with their words. */
export function states(answer: GameAnswer, subject: ObjectId) {
  return (answer.facts ?? [])
    .filter((fact) => fact.subject === subject && ["wetness", "heat", "holds"].includes(fact.fact))
    .map((fact) => `${fact.fact} ${fact.value}: ${fact.words}`);
}

export const lit = (act: (action: GameAction) => GameAnswer) => {
  act({ kind: "pickup", objectId: lantern });
  return act({ kind: "light", target: lantern });
};

