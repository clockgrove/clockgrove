import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";

import {
  createWorldState,
  type OwnershipPolicy,
  reduceWorldEvent,
  splitIntoPlaces,
  visitorKey,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  type BringingItem,
  type BroughtThing,
  canonicalSerialize,
  createDeterministicIdSource,
  createScheduleQueue,
  createWorldSchedules,
  DWELL_PRIORITY,
  DWELL_SCHEDULE_KIND,
  dwellScheduleId,
  initializeNamedRandomStreams,
  returnBody,
  sensesOf,
  serializeNamedRandomState,
  stepOutBody,
  visitorsOf,
  worldRows,
  worldValueFromRows,
} from "@clockgrove/kernel";
import { expect } from "vitest";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  seedGenesis,
} from "../../simulator/src/index.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import {
  changesWorld,
  decodeStoredPartitionDocument,
  executeGameDeadline,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  roundPlayers,
  type TimelineClockPolicy,
  visitorsJudged,
  type WorldCommandAppend,
} from "../src/index.js";
import { visitorChoices } from "../src/world-command/choices.js";
import type {
  CharacterAnswers,
  CharacterModel,
  LockedPartitionState,
  WorldCommandPorts,
  WorldCommandStep,
} from "../src/world-command.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

export type Policy = ReturnType<typeof parseVisitorPolicy>;
export const PLAYERS = {
  ada: "visitor-person-1",
  ana: "visitor-person-1",
  bo: "visitor-person-2",
  cal: "visitor-person-3",
} as const;
export type Player = keyof typeof PLAYERS;

/** Commands used by the recorded lighthouse playtests. */
type PlaytestAction =
  | { readonly kind: "move"; readonly exit: string }
  | { readonly kind: "read" | "pickup"; readonly objectId: string }
  | { readonly kind: "lift"; readonly objectId: string; readonly personId: string }
  | {
      readonly kind: "accept";
      readonly objectId: string;
      readonly personId: string;
      readonly help: "lift";
    }
  | { readonly kind: "let-go" }
  | { readonly kind: "teach"; readonly knowHow: string; readonly to: string }
  | { readonly kind: "learn"; readonly knowHow: string; readonly from: string }
  | {
      readonly kind: "use";
      readonly toolId: string;
      readonly targetId: string;
      readonly use: string;
    };
function sent(action: PlaytestAction): readonly [type: string, payload: object] {
  switch (action.kind) {
    case "move":
      return ["visitor.move", { exit: action.exit }];
    case "pickup":
      return ["visitor.mobility", { action }];
    case "use": {
      const { kind: _use, ...use } = action;
      return ["visitor.use", use];
    }
    // Learning from a character is asking it to teach: one act of teaching, by whoever knows.
    case "learn": {
      const taught = { kind: "teach", knowHow: action.knowHow };
      return ["visitor.ask", { characterId: action.from, action: taught }];
    }
    default:
      return ["visitor.commons", { action }];
  }
}

export const PERCEPTION = {
  policyVersion: "people-1",
  actors: ["beacon.lamp", "beacon.master", "beacon.pilot"],
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [
      { modality: "sight", range: 20_000 },
      { modality: "sound", range: 20_000 },
    ],
    viewers: [],
    subscribers: [],
    attention: [],
    occlusions: [],
    access: [],
  },
};

/** A game's question, and the record and notebook an answer to it is held against. */
export const QUESTION = [{ ask: "Who came?", event: "joined", answer: "person" }] as const;
export const ACCOUNT = {
  head: 0n,
  claims: QUESTION,
  learned: ["seen"],
  record: [{ answer: "bo", causes: ["seen"] }],
};

/** The lighthouse as a living world, which `edit` changes; a player joins with their first act. */
export async function living(
  edit: ((policy: Policy) => object) | Awaited<ReturnType<typeof lighthouseSource>>,
  facts: object[] = [],
  /** The roles of memberships that have any, by persona. */
  roles: Readonly<Record<string, readonly string[]>> = {},
  perception: object = PERCEPTION,
  /** Whose things are, by the pack's word. */
  ownership?: OwnershipPolicy,
  trading = false,
  privateWorld = false,
  characterModel?: CharacterModel,
) {
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const source = typeof edit === "function" ? await lighthouseSource(edit) : edit;
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const { spaces } = validated.value;
  if (typeof edit !== "function") facts = [...(validated.value.facts ?? [])];
  const declared = behaviorPackOf(validated.value, seeded.value.bundle.artifact)!;
  const pack = {
    ...declared,
    policy: {
      ...declared.policy,
      ...(ownership && { ownership }),
      ...(trading && { trading: { schemaVersion: 1 as const } }),
    },
  };
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const random = initializeNamedRandomStreams({ version: 1, seed: "hall" }, [
    ...new Set([
      ...(policy.holdings ?? []).map((deck) => deck.stream),
      ...(pack.policy.lifecycle ? ["lifecycle"] : []),
    ]),
  ]);
  // What a character was born knowing is stored apart, so it is no part of what an act leaves.
  const { scriptedCognition: _private, ...born } = seeded.value.bundle.state;
  let state: WorldState = { ...born, ...(trading && { trades: [] }) };
  let acts = 0;
  let brought: readonly BroughtThing[] = [];
  /** The remain-in-region schedules of whatever `dwell` named. */
  let dwelling: ReturnType<typeof createWorldSchedules> = [];

  let warningActHash: string | undefined;
  let company = false;
  async function act(
    who: Player | "beacon.pilot" | "beacon.master",
    type: string,
    payload: object,
    clockPolicy?: TimelineClockPolicy,
    wallTime = 1000n,
    bringing?: BringingItem,
    choose?: (
      request: Parameters<NonNullable<WorldCommandPorts["referee"]>["dispatch"]>[0]["request"],
    ) => unknown,
  ) {
    const byCharacter = who === "beacon.pilot" || who === "beacon.master";
    const persona = byCharacter ? "nobody" : PLAYERS[who];
    const identity = {
      principalId: `${persona}-player`,
      worldMembershipId: `${persona}-member`,
      personaId: persona,
    };
    acts += 1;
    const request = fixtureRequest(
      {
        ...FIXTURE_SCOPE,
        tenantId: state.tenantId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        partitionId: state.partitionId,
        spaceId: "beacon.hall",
        principalId: identity.principalId,
      },
      `act-${acts}`,
      [],
    );
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    let append!: WorldCommandAppend;
    let snapshot!: LockedPartitionState;
    const decisions = createWorldSchedules(
      state,
      pack,
      createDeterministicIdSource({
        commandId: decodeOpaqueId("seed", "CommandId"),
        eventIndex: 0,
        randomStream: "world",
      }),
    );
    const document = {
      state,
      randomState: serializeNamedRandomState(random),
      schedules: createScheduleQueue([...decisions, ...dwelling]),
    };
    const settling = type === "world.game-deadline";
    const command = {
      ...request,
      authorization: { ...request.authorization, ...caller },
      authorityDecision: {
        ...request.authorityDecision,
        inputs: {
          ...request.authorityDecision.inputs,
          ...caller,
          ...identity,
          ...(roles[persona] && { roles: roles[persona] }),
          grants: ["runtime:world-command"],
        },
      },
      command: {
        ...request.command,
        schemaVersion: 1,
        type,
        expected: { partitionRevision: state.revision },
        attribution: {
          ...request.command.attribution,
          ...(byCharacter ? { effectiveActorId: who } : { ...identity, effectiveActorId: persona }),
        },
        payload: { schemaVersion: 1, ...payload },
      },
      ...(byCharacter && { ruleFiringId: "firing", perceivedEventId: "seen" }),
    } as never;
    let characterAnswers: CharacterAnswers | undefined;
    let ruling: unknown;
    const referee: WorldCommandPorts["referee"] = choose && {
      alias: "judge",
      words: { alias: "words", around: { people: [], residents: [], passed: [] } },
      async dispatch(prepared) {
        const { request } = prepared;
        const { alias, callId, tenantId, worldId, principalId, personaId, spaceId } = request;
        const answer = {
          ok: true,
          reply: {
            status: "completed",
            value: { proposal: choose(request) },
            record: {
              alias,
              callId,
              costMicrousd: null,
              attribution: {
                tenantId,
                worldId,
                principalId,
                personaId,
                actorId: null,
                audience: { kind: "space", id: spaceId },
              },
            },
          },
        } as const;
        ruling = { prepared, answer };
        return answer;
      },
    };
    const installed = {
      policy,
      contentHash: pack.contentHash,
      spaceDefinitions: spaces,
      facts,
      playerNameSkeleton: (name: string) => name,
    } as NonNullable<WorldCommandPorts["visitors"]>;
    const ports = {
      referee,
      characterModel,
      ...(!settling && { visitors: installed }),
      accountEvidence: ACCOUNT,
      mayStop: async () => privateWorld,
      wallTime: () => wallTime,
      perception: { policyFor: async () => perception },
      behavior: {
        behaviorFor: async () => pack,
        spacesFor: async () => spaces,
        visitorFactsFor: async () => facts,
        visitorPolicyFor: async () => policy,
      },
      journal: {
        ...((characterModel || referee) && {
          async recordRefereeAnswer(_: unknown, answers: CharacterAnswers) {
            if (!referee) characterAnswers = answers;
          },
        }),
        async executeWorldCommand(_: unknown, step: WorldCommandStep) {
          const bodies = (state.visitors ?? []).filter(({ spaceId }) => spaceId !== null);
          // As in the journal, standing responses need the complete state after the triggering act.
          const standing = bodies.filter((body) => body.standing && "instruction" in body.standing);
          const live = new LivePartition(document as never);
          // Exercise rule firings on a live header, as after an earlier place update.
          if (byCharacter && state.structure?.some((part) => part.build)) {
            live.begin(pack).moveClock(state.simulationTime);
            live.settle(true);
          }
          const anchor = bodies.find(({ personaId }) => personaId === persona)?.spaceId ?? null;
          const command = {
            type,
            payload,
            attribution: byCharacter ? { effectiveActorId: who } : identity,
          } as never;
          const led = visitorsJudged(
            command,
            state.lifts,
            visitorsOf(state),
            state.gifts,
            state.holdsFor,
          );
          const remote = pack.policy.places?.[1]?.spaces[0];
          snapshot = {
            ...(remote && {
              elsewhere: {
                memberships: [{ ...identity, spaceId: remote }],
                ...(company && {
                  company: new Map(
                    bodies.map((body) => [body.principalId, [{ ...body, spaceId: remote }]]),
                  ),
                }),
                present: false,
                players: 0,
              },
            }),
            refereeDecision: ruling,
            characterAnswers,
            warningActHash,
            clockPolicy,
            document,
            ...(standing.length || settling ? {} : { live }),
            schedules: document.schedules,
            coveredHeadSequence: 0n,
            revision: state.revision,
            packContentHash: pack.contentHash,
            visitorAnchor: anchor,
            visitorSenses: sensesOf(
              visitorsOf(state),
              bodies.find(({ personaId }) => personaId === persona),
            ),
            visitorListeners: bodies,
            bringing,
            brought,
            players: (state.visitors ?? []).filter(({ needs }) => !needs?.diedBy),
            visitorRoles: Object.fromEntries(
              [...led, ...standing, ...roundPlayers(command, state)].map((body) => [
                visitorKey(body),
                roles[body.personaId] ?? [],
              ]),
            ),
            holdings: {
              possessions: state.entities.flatMap(({ objectId, heldBy }) =>
                heldBy ? [{ objectId, holder: heldBy }] : [],
              ),
              presentPersonas: bodies.flatMap(({ personaId, spaceId }) =>
                spaceId === anchor && personaId !== persona ? [personaId] : [],
              ),
            },
          } as never;
          append = step(snapshot);
          expect(live.steps()?.materialized ?? 0).toBe(0);
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never;
    if (settling) {
      const { tenantId, worldId, timelineId } = state;
      await executeGameDeadline(
        {
          authorization: { ...request.authorization, principalId: `system:world:${worldId}` },
          target: { tenantId, worldId, timelineId },
          route: request.route,
        } as never,
        state.revision,
        wallTime,
        ports,
      );
    } else await executeWorldCommand(command, ports);
    // The journal alone gives the state the act left.
    const told: WorldEvent[] = [];
    const replayed = append.events.reduce((at, event) => {
      if (event.type === "visitor.brought") brought = [...brought, event.payload as BroughtThing];
      if (changesWorld(event.type)) return replayVisitorEvent(at, event);
      const { kernelEvent } = (event.payload ?? {}) as { kernelEvent?: never };
      if (!kernelEvent) return at;
      told.push(decodeCanonicalNode(kernelEvent) as WorldEvent);
      return reduceWorldEvent(at, told.at(-1)!);
    }, state);
    if (append.state) {
      const kept = new Set(append.state.schedules.map(({ scheduleId }) => scheduleId));
      dwelling = dwelling.filter(({ id }) => kept.has(id));
      state = decodeStoredPartitionDocument(append.state).state;
      // Stored rows give many materials in key order, whatever order the replay listed them in.
      expect(worldValueFromRows(worldRows(replayed))).toEqual(state);
    }
    const result = append.stableResult as {
      refusal?: { code: string; reason: string; actHash?: string };
    };
    warningActHash = result.refusal?.actHash;
    return {
      ...result,
      choicesBefore: (view: Parameters<typeof visitorChoices>[1]) =>
        visitorChoices([command, snapshot, installed, pack], view),
      commandId: request.command.commandId,
      events: append.events,
      clock: append.clockPolicy,
      code: result.refusal?.code,
      told,
      append,
      types: append.events.map((event) => event.type),
      /** The world's revision each of them says the act it is about left. */
      atRevisions: (append.perceptions?.perceptions ?? []).map(
        ({ draft }) => (draft.payload as { sourceRevision: number }).sourceRevision,
      ),
      revision: Number(state.revision),
      /** What residents perceived of it: who, which event, and who they saw do it. */
      perceived: (append.perceptions?.perceptions ?? []).flatMap(({ draft }) => {
        const { sourceEventType, perceived } = draft.payload as {
          sourceEventType: string;
          perceived?: { actorIds?: readonly string[] };
        };
        return draft.type === "PerceptionRecorded"
          ? [[draft.actorId, sourceEventType, perceived?.actorIds]]
          : [];
      }),
    };
  }
  return {
    act,
    policy,
    decisionIntervalMs: pack.policy.decisionIntervalMs,
    state: () => state,
    separate(spaceId: string, admitCompany = false) {
      company = admitCompany;
      pack.policy.places = [
        { placeId: "here", spaces: spaces.map(({ id }) => id).filter((id) => id !== spaceId) },
        { placeId: "there", spaces: [spaceId] },
      ];
      state = splitIntoPlaces(
        pack.policy,
        state,
        spaces.map(({ id, frame }) => ({ spaceId: id, frameId: frame.frameId })),
      )[0]!.state;
    },
    critical(who: Player) {
      state = createWorldState({
        ...state,
        visitors: state.visitors!.map((body) =>
          body.personaId === PLAYERS[who]
            ? { ...body, needs: { ...body.needs!, health: 0 } }
            : body,
        ),
      });
    },
    openGame(game: NonNullable<WorldState["games"]>["open"][number]) {
      state = {
        ...state,
        games: { started: [{ game: game.game, count: 1 }], open: [game], ended: [], tables: [] },
      };
    },
    offer(offer: object) {
      const trades = [{ ...offer, deadline: state.simulationTime + 1_000_000n }];
      state = createWorldState({ ...state, trades } as never);
    },
    stepOut(leader?: Player) {
      state = stepOutBody(
        state,
        this.body("bo")!,
        decodeOpaqueId("departure", "EventId"),
        policy,
        leader && this.body(leader),
      );
    },
    back() {
      state = returnBody(state, this.body("bo")!);
    },
    /** Whoever went after a visitor has forgotten them. */
    forget() {
      const { pursuits: _, ...rest } = state;
      state = rest;
    },
    trail: () => state.pursuits?.[0],
    now: () => state.simulationTime,
    /** The world's own alarm at `wallTime`, which settles a closed round. */
    alarm: (clock: TimelineClockPolicy, wallTime: bigint) =>
      act("ada", "world.game-deadline", {}, clock, wallTime),
    join: (who: Player) => act(who, "visitor.join", {}),
    /** The recorded input as it stands, sent by the player who made it. */
    play: ([who, action]: readonly [Player, PlaytestAction]) => act(who, ...sent(action)),
    body: (who: Player) => state.visitors?.find(({ personaId }) => personaId === PLAYERS[who]),
    thing: (id: string) => state.entities.find(({ objectId }) => objectId === id),
    lifts: () => state.lifts,
    /** Things that have just entered a region they have an hour to stay in. */
    dwell(...things: string[]) {
      const { simulationTime: enteredAt, tenantId, worldId, timelineId, partitionId } = state;
      const [{ frameId, version: frameVersion }] = state.spatialFrames as [
        WorldState["spatialFrames"][number],
      ];
      const durationMs = 3_600_000n;
      const regionId = "stay";
      const shape = { kind: "rectangle", min: [-99_999n, -99_999n], max: [99_999n, 99_999n] };
      const region = { regionId, version: 1, frameId, frameVersion, shape, dwell: { durationMs } };
      state = createWorldState({ ...state, spatialRegions: [region] } as never);
      dwelling = things.map((objectId) => {
        const id = dwellScheduleId(objectId, regionId);
        const dueAt = enteredAt + durationMs;
        return {
          id,
          tenantId,
          worldId,
          timelineId,
          ownerPartitionId: partitionId,
          dueAt,
          priority: DWELL_PRIORITY,
          tieBreakKey: canonicalSerialize([objectId, regionId]),
          kind: DWELL_SCHEDULE_KIND,
          payloadVersion: 1,
          payload: { schemaVersion: 1, objectId, regionId, regionVersion: 1, enteredAt },
          idempotencyKey: `${id}:${dueAt}`,
          catchUpClass: "exact",
        } as never;
      });
    },
    dwellers: () => dwelling.map(({ payload }) => payload.objectId),
    /** Puts something in the world that the pack does not. */
    set(edit: (state: WorldState) => WorldState) {
      state = createWorldState(edit(state));
    },
    /** World time goes by, and nothing else. */
    later(ms: bigint) {
      state = createWorldState({ ...state, simulationTime: state.simulationTime + ms } as never);
    },
  };
}
