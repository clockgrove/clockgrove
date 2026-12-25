// test-tier: 0
// test-seconds: 0.2
// test-claim: A resident believes what it saw or heard a visitor do to what is another's: who took it
//   in the light, only that something broke in the dark; a replay of the journal believes the same

import type { PrincipalId, SpaceId, StreamId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  DEFAULT_BELIEF_POLICY,
  emptyVisitorSenses,
  type PerceivedCognition,
  type Possession,
  perceptionPolicyOf,
  reviseWorldBeliefs,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  decodePartitionState,
  encodePartitionState,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  physicalSources,
  rebuildActorCognition,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const hall = "hall" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const named = (id: string) => ({ id, name: id, description: id });
const allow = "allow" as const;
const visitors = (dark: boolean) => ({
  type: "clockgrove.visitor-policy",
  entrySpaceId: hall,
  spaces: [
    { ...named(hall), ...(dark && { dark: true }), exits: [{ name: "north", to: "yard" }] },
    { ...named("yard"), exits: [{ name: "south", to: hall }] },
  ],
  entities: [
    { ...named("jar"), targetUses: ["strike"], visitorUses: ["strike"] },
    { ...named("mallet"), toolUses: ["strike"] },
    named("keeper"),
    named("smith"),
  ],
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: { pickup: allow, drop: allow, give: allow, moveWithinSpace: allow },
      },
    ],
    archetypes: [{ id: "thing", mobility: "world" }],
    acceptsGifts: ["keeper"],
  },
});
const senses = (dark: boolean) =>
  perceptionPolicyOf([
    {
      id: "senses",
      version: 1,
      value: {
        type: "clockgrove.perception-policy",
        schemaVersion: 1,
        actors: ["keeper", "porter", "smith"],
        modality: "sight",
        modalities: {},
        policy: {
          version: 3,
          modalities: [
            { modality: "sight", range: 1000 },
            { modality: "sound", range: 1000 },
          ],
          viewers: [],
          subscribers: [],
          attention: [],
          occlusions: [],
          access: [],
        },
      },
    },
    { id: "ways", version: 1, value: visitors(dark) },
    {
      id: "deeds",
      version: 1,
      value: {
        type: "clockgrove.deed-policy",
        schemaVersion: 1,
        belongings: [{ objectId: "jar", ownerId: "keeper" }],
      },
    },
  ])!;
const spaceDefinitions = ["hall", "yard"].map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: "floor" },
}));
const at = (objectId: string, spaceId: string, x: number, more: object) => ({
  objectId,
  spaceId,
  archetypeId: "thing@1",
  pose: { frameId: "floor", frameVersion: 1, coordinates: [BigInt(x), 0n] },
  ...more,
});
const thing = (material: string, mass: number) => ({
  containment: { kind: "object", capacity: 1 },
  physics: { mass, material, shape: "box", movable: true, breakable: true },
});
const someone = { conversationMode: "cognitive" };
const birth = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: [
    {
      frameId: "floor",
      version: 1,
      dimensions: 2,
      unit: { name: "millimetre", fractionalDigits: 0 },
      axes: {
        axes: [
          { name: "x", positiveDirection: "east" },
          { name: "y", positiveDirection: "north" },
        ],
      },
      origin: [0n, 0n],
      gravity: { kind: "constant-vector", vector: [0n, -9800n] },
    },
  ],
  entities: [
    at("jar", hall, 0, thing("glass", 300)),
    at("keeper", hall, 1, someone),
    at("mallet", hall, 2, thing("steel", 900)),
    at("porter", "yard", 3, someone),
    at("smith", hall, 4, someone),
  ],
} as never);

type Act = readonly [type: string, payload: object, held: readonly string[]];

/** Ada's acts in the hall, one after another, and what each resident comes to believe of them. */
async function acts(dark: boolean, steps: readonly Act[]) {
  const perception = senses(dark);
  const page: object[] = [];
  const live: PerceivedCognition[] = [];
  let state: WorldState = birth;
  for (const [index, [type, payload, held]] of steps.entries()) {
    const request = fixtureRequest(
      { ...FIXTURE_SCOPE, ...visitor, spaceId: hall } as never,
      `act-${index}`,
      [],
    );
    const identity = { ...visitor, worldMembershipId: "member" };
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...request.authorization, ...caller },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...request.authorityDecision.inputs,
            ...caller,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...request.command,
          type,
          expected: { partitionRevision: state.revision },
          attribution: { ...request.command.attribution, ...identity, effectiveActorId: "ada" },
          payload: { schemaVersion: 1, ...payload },
        },
      } as never,
      {
        visitors: { policy: visitors(dark), contentHash: "pack", spaceDefinitions },
        behavior: {
          behaviorFor: async () => ({ contentHash: "pack", policy: { version: "1" } }) as never,
        },
        perception: { policyFor: async () => perception },
        journal: {
          async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
            append = step({
              document: { state, randomState: "untouched", schedules: [] },
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: "pack",
              visitorAnchor: hall,
              visitorSenses: emptyVisitorSenses,
              holdings: {
                possessions: held.map(
                  (objectId) =>
                    ({ objectId, holder: { kind: "persona", personaId: "ada" } }) as Possession,
                ),
                presentPersonas: [],
              },
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    expect(append.stableResult, JSON.stringify([type, append.stableResult])).toMatchObject({
      status: "committed",
    });
    state = decodePartitionState(append.state as never).state;
    page.push(
      ...append.events.map((event) => ({ ...event, commandId: request.command.commandId })),
    );
    live.push(...(append.perceptions?.perceptions ?? []));
  }
  const history: BeliefHistoryRevision[] = [];
  const revised = reviseWorldBeliefs(live, {
    policy: DEFAULT_BELIEF_POLICY,
    scope: { worldId: "world", timelineId: "live" },
    history,
  });
  const beliefs: Record<string, unknown[]> = {};
  for (const actorId of perception.actors) {
    const rebuilt = await rebuild(actorId, page, state);
    expect(rebuilt).toEqual(
      revised.perceptions.map(({ draft }) => draft).filter((draft) => draft.actorId === actorId),
    );
    beliefs[actorId] = rebuilt
      .filter(({ type }) => type === "BeliefRevised")
      .map(({ payload }) => [(payload.proposition as { relation: string }).relation, payload.deed]);
  }
  return beliefs;

  async function rebuild(actorId: string, events: object[], end: WorldState) {
    const unexpected = (): never => {
      throw new Error("unexpected I/O or model call");
    };
    const { drafts } = await rebuildActorCognition(
      {
        tenantId: birth.tenantId,
        principalId: visitor.principalId,
        privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
      },
      birth,
      perception,
      actorId,
      1n,
      {
        birth: { readBirth: unexpected },
        decodeResource: unexpected,
        artifacts: { put: unexpected, get: unexpected },
        events: new JournalRangeReader(
          { readPartitionRows: unexpected, readStreamRows: unexpected },
          JOURNAL_EVENT_REGISTRY,
        ),
        snapshots: {
          record: unexpected,
          list: unexpected,
          readCognition: unexpected,
          readCommitted: async () => ({
            scope: { ...birth, spaceId: hall },
            streamId: "scene" as StreamId,
            coveredPartitionSequence: 1n,
            coveredStreamSequence: 1n,
            continuationOpen: false,
            packContentHash: "pack",
            stored: encodePartitionState({ state: end, randomState: "[1,[]]", schedules: [] }),
          }),
        },
        perceptionBaseline: async () => ({
          state: birth,
          coveredPartitionSequence: 0n,
          parentTimelineId: "parent",
          replay: unexpected,
          historyAtCut: async () => ({ beliefs: [], relationships: [] }),
          perceptionSequence: 0n,
          drafts: [],
          sources: async () => physicalSources(events as never),
        }),
      } as never,
      DEFAULT_BELIEF_POLICY,
    );
    return drafts;
  }
}

const move = (action: object, held: readonly string[]): Act => [
  "visitor.mobility",
  { action },
  held,
];
const strike: Act = [
  "visitor.use",
  { toolId: "mallet", targetId: "jar", use: "strike" },
  ["mallet"],
];
const jar = { objectId: "jar" };
const doer = { personId: "ada", confidence: 9000, source: "seen", since: 100 };
const seen = { at: 100, atRevision: 8, placeId: hall, source: "seen", since: 100 };
const what = { ...seen, thingId: "jar", ownerId: "keeper", doer };

it("knows a visitor by its deeds in the light, and by their noise in the dark, live and on replay", async () => {
  // Nobody hears a hand close on a jar, so the porter next door knows nothing of the first two.
  expect(
    await acts(false, [
      move({ kind: "pickup", ...jar }, []),
      move({ kind: "give", ...jar, recipient: { kind: "character", objectId: "keeper" } }, ["jar"]),
    ]),
  ).toEqual({
    keeper: [
      ["took", what],
      ["returned", { ...what, atRevision: 9 }],
    ],
    porter: [],
    smith: [
      ["took", what],
      ["returned", { ...what, atRevision: 9 }],
    ],
  });
  const heard = { at: 100, atRevision: 8, source: "heard", since: 100 };
  const next = [["broke", { ...heard, heard: { at: "yard", distance: 1, way: hall } }]];
  expect(await acts(false, [strike])).toEqual({
    keeper: [["broke", what]],
    porter: next,
    smith: [["broke", what]],
  });
  // In the dark a taking is not noticed at all, and a breaking is a noise in the room.
  const noise = [["broke", { ...heard, placeId: hall }]];
  expect(await acts(true, [strike])).toEqual({ keeper: noise, porter: next, smith: noise });
});
