import { join } from "node:path";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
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
  type PrivateGameDefinition,
  seedGenesis,
} from "../../src/index.js";
import { engineFixture } from "../engine-fixture.js";
import { loadPack } from "../conformance/pack-source.js";
import { type FixtureSource, type Json, sha256Hex } from "./lamp-hall.js";
import { editVisitorPolicy } from "./winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);

const thing = (name: string) => decodeOpaqueId(`cave.${name}`, "ObjectId");
export const lantern = thing("lantern");
export const stone = thing("stone");
export const key = thing("key");
export const rag = thing("rag");
export const jug = thing("jug");
export const seal = thing("seal");
export const bucket = thing("bucket");
export const stool = thing("stool");
/** The cave's heavy grey stone, which no cave rule names. */
export const slate = thing("slate");

export type Fact = [
  subject: string,
  fact: string,
  value: PlainFactRecord["value"],
  status?: "sealed",
];

// The element class the author confirmed for each material these journeys use.
const CLASSES = { beeswax: "wax", brass: "hard", clay: "hard", linen: "cloth", pine: "wood" };

// Two loose things and three fixtures beside what each game already has.
const THINGS = { rag: "hut", jug: "hut", seal: "hut", bucket: "hut", stool: "mouth" } as const;

/** `source` with these things standing in it, these plain facts and fire as told. */
async function furnished(source: FixtureSource, facts: readonly Fact[], fire: boolean) {
  const { manifest, resources } = source;
  const model = manifest.actors[0] as Json;
  const template = decodeResource(resources[model.path]!, model.path) as Json;
  for (const [name, room] of Object.entries(THINGS)) {
    const path = `actors/${name}.json`;
    resources[path] = encodeResource({
      ...template,
      id: `cave.${name}`,
      placement: { ...template.placement, space: { id: `cave.${room}`, version: 1 } },
    });
    const sha256 = await sha256Hex(resources[path]!);
    manifest.actors.push({ id: `cave.${name}`, path, version: 1, sha256 });
  }
  manifest.facts = facts
    .map(([subject, fact, value, status]) => ({
      subject: subject === "visitor" ? subject : `cave.${subject}`,
      fact,
      status: status ?? "confirmed",
      value,
    }))
    .sort((a, b) =>
      a.subject === b.subject ? (a.fact < b.fact ? -1 : 1) : a.subject < b.subject ? -1 : 1,
    );
  manifest.elementClasses = Object.entries(CLASSES).map(([material, name]) => ({
    material,
    status: "confirmed",
    class: name,
  }));
  return editVisitorPolicy(source, (policy) => {
    const cave = policy.game?.cave;
    return {
      ...policy,
      entities: [
        ...policy.entities,
        ...Object.keys(THINGS).map((name) => ({ id: `cave.${name}`, name, description: name })),
      ],
      game: {
        ...policy.game,
        ...(cave && {
          cave: {
            ...cave,
            items: [
              ...cave.items,
              { id: "cave.rag", weight: 1 },
              { id: "cave.jug", weight: 1 },
            ],
          },
        }),
        ...(fire && { fire: true }),
      },
    };
  });
}

/** The six-room cave of `engineFixture`, furnished. */
export async function caveSource(
  facts: readonly Fact[],
  { fire = false, visitors }: { fire?: boolean; visitors?: number } = {},
) {
  const { source } = await engineFixture();
  const cave = await furnished(source as unknown as FixtureSource, facts, fire);
  if (visitors === undefined) return cave;
  return editVisitorPolicy(cave, (policy) => ({
    ...policy,
    game: { ...policy.game, visitors: { maximum: visitors } },
  }));
}

/** The humming stone expedition, furnished. */
export async function expeditionSource(facts: readonly Fact[], { fire = false } = {}) {
  const { source } = await loadPack(join(import.meta.dirname, "engine-expedition"));
  return furnished(source as unknown as FixtureSource, facts, fire);
}

/** `source` built and seeded as a host does it. */
export async function definitionOf(source: FixtureSource): Promise<PrivateGameDefinition> {
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  return {
    state: seeded.value.bundle.state,
    policy: {
      ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
      spaceDefinitions: validated.value.spaces,
      ...(validated.value.facts && { facts: validated.value.facts }),
      elementClasses: validated.value.elementClasses!,
    },
  };
}

interface Played {
  readonly definition: PrivateGameDefinition;
  readonly world: ReturnType<typeof createPrivateGameWorld>;
  readonly issuer: GameIssuer;
  readonly session: ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>;
  /** An act that must be accepted. */
  readonly act: (action: GameAction) => GameAnswer;
  /** What the last action's journal entry recorded as appearing, moving or leaving. */
  readonly matter: () => Extract<GameEvent, { kind: "action" }>["matter"];
}

/** A private game of `source`, started. */
export async function playIn(source: FixtureSource): Promise<Played> {
  const definition = await definitionOf(source);
  let serial = 0;
  const issuer: GameIssuer = {
    issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }),
  };
  const world = createPrivateGameWorld(definition, issuer);
  const session = world.start(issuer);
  const act = (action: GameAction) => {
    const answer = session.act(action);
    expect(answer.refusal).toBeUndefined();
    return answer;
  };
  const matter = () => {
    const last = session.snapshot().journal.findLast((entry) => entry.kind === "action");
    return last?.kind === "action" ? last.matter : undefined;
  };
  return { definition, world, issuer, session, act, matter };
}

/** The words an answer tells of one subject. */
export function words(answer: GameAnswer, subject: string) {
  return (answer.facts ?? []).filter((fact) => fact.subject === subject).map(({ words }) => words);
}
