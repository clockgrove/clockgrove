// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: Installed visitor needs follow elapsed world events and survive live and cold replay.
import { LiveWorld, serializeNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { shop } from "../../kernel/test/shop.scenario.js";
import { COMFORT_SPEC, wellbeingWorld } from "../../kernel/test/wellbeing.scenario.js";
import { withoutPlayerVitals } from "../src/belief-privacy.js";
import {
  computePayloadHash,
  continueWorldCommand,
  decodeCanonicalNode,
  decodePartitionState,
  decodeWorldContinuation,
  encodeCanonicalNode,
  executeWorldCommand,
  LivePartition,
  type LockedPartitionState,
  replayPartition,
  type WorldCommandAppend,
  type WorldCommandStep,
  WorldTimeWorkPendingError,
  withoutBeliefs,
} from "../src/index.js";
import { encodePartitionCognition, plainValue } from "../src/partition-state.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const comfort = await wellbeingWorld({
  ...COMFORT_SPEC,
  hunger: 0,
  wellbeing: { ...COMFORT_SPEC.wellbeing, urgentThirst: 5 },
});
function world(enabled: boolean, hot: boolean, maxInputs = 1000, scenario = comfort) {
  const { template, state, schedules } = scenario;
  const behavior = template.pack.pack;
  const scope = {
    ...FIXTURE_SCOPE,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    spaceId: "zone",
  };

  const policy = {
    entrySpaceId: "zone",
    spaces: [{ id: "zone", name: "Room", description: "Room", exits: [] }],
    entities: [],
    ...(enabled && { playerNeeds: {} }),
  };
  const live = new LivePartition({
    state,
    schedules,
    randomState: serializeNamedRandomState(template.randomState),
  });
  let document = live.document;
  let continuation: LockedPartitionState["continuation"];
  const journal: unknown[] = [];
  const head = () => BigInt(journal.length);
  async function run(targetTime?: bigint, runAt?: bigint, lazy = false) {
    const joining = targetTime === undefined;
    const type = joining ? "visitor.join" : "world.advance";
    const request = fixtureRequest(scope, "body-" + journal.length, []);
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const who = {
      principalId: scope.principalId,
      personaId: "player",
      worldMembershipId: "member",
    };
    const attribution = {
      ...request.command.attribution,
      ...(joining && { ...who, effectiveActorId: who.personaId }),
    };
    const revision = document.state.revision;
    let append!: WorldCommandAppend;
    const ports = {
      dueWork: { pendingWork: async () => ({ continuation }) },
      behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
      ...(joining && { visitors: { policy, contentHash: behavior.contentHash } }),
      journal: {
        executeWorldCommand: async (_: unknown, step: WorldCommandStep) => {
          try {
            append = step({
              document,
              ...(hot && { live }),
              revision,
              schedules: document.schedules,
              ...(continuation && { continuation }),
              coveredHeadSequence: head(),
              packContentHash: behavior.contentHash,
              holdings: { possessions: [], presentPersonas: [] },
              visitorAnchor: null,
            } as never);
          } catch (error) {
            if (hot) live.settle(false);
            throw error;
          }
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never;
    if (continuation) {
      await continueWorldCommand(
        {
          authorization: request.authorization,
          target: request.command.target,
          route: request.route!,
        },
        ports,
      );
    } else
      await executeWorldCommand(
        {
          ...request,
          ...(runAt !== undefined && { runAt }),
          ...(joining && {
            authorization: { ...request.authorization, ...person },
            authorityDecision: {
              ...request.authorityDecision,
              inputs: {
                ...request.authorityDecision.inputs,
                ...person,
                ...who,
                grants: ["runtime:world-command"],
              },
            },
          }),
          command: {
            ...request.command,
            schemaVersion: 1,
            type,
            expected: { partitionRevision: revision },
            attribution,
            payload: {
              schemaVersion: 1,
              ...(!joining && {
                targetTime,
                ...(lazy && { lazy }),
                maxInputs,
                maxEvents: 1000,
              }),
            },
          },
        } as never,
        ports,
      );
    expect(append.stableResult).toMatchObject({ status: "committed" });
    if (hot) live.settle(true);
    const before = document.state;
    document = hot
      ? live.document
      : decodePartitionState(append.state!, encodePartitionCognition(before));
    if (lazy) {
      const rows = LiveWorld.from(before);
      for (const event of append.events) {
        const { kernelEvent } = event.payload as { kernelEvent: never };
        rows.replay(plainValue(decodeCanonicalNode(kernelEvent)) as never);
      }
      expect(rows.state).toEqual(document.state);
    }
    for (const event of append.events)
      journal.push({ ...structuredClone(event), partitionSequence: head() + 1n });
    const replay = await replayPartition(
      scope as never,
      { state, coveredPartitionSequence: 0n },
      head(),
      { events: { readPartition: async () => journal } } as never,
    );
    expect(replay.state).toEqual(document.state);
    const open = append.continuation;
    continuation = open
      ? { commandId: open.commandId, record: decodeWorldContinuation(open) }
      : undefined;
    return {
      more: !!open,
      state: document.state,
      needs: document.state.visitors![0]!.needs,
      events: append.events,
    };
  }
  return run;
}

it("settles resident boundaries and records the event causing illness", async () => {
  for (const hot of [true, false]) {
    const run = world(true, hot);
    expect((await run()).needs).toMatchObject({ hunger: 0, health: 10000, integratedAt: 0n });
    expect((await run(1333n)).needs).toMatchObject({
      hunger: 6,
      hungerRemainder: 665n,
      thirst: 6,
      thirstRemainder: 665n,
      health: 9500,
      healthRemainder: 500n,
    });
    // Even a millisecond without scheduled work needs a recorded boundary.
    await expect(run(undefined, 1334n)).rejects.toBeInstanceOf(WorldTimeWorkPendingError);
    const boundary = await run(1334n, undefined, true);
    expect(boundary.events.map((event) => event.type)).toEqual(["time.advanced"]);
    expect(boundary.needs).toMatchObject({ integratedAt: 1334n, thirstRemainder: 670n });
    const { needs, events } = await run(12000n);
    expect(needs).toMatchObject({ integratedAt: 12000n, wetness: 6000, health: 0 });
    expect(events.map((e) => e.eventId)).toContain(needs!.illness);
  }
});

it("leaves an undeclared body free of needs", async () => {
  const run = world(false, true);
  expect((await run()).needs).toBeUndefined();
  expect((await run(1333n)).needs).toBeUndefined();
});

it("resumes resident boundaries across committed chunks live and cold", async () => {
  for (const hot of [true, false]) {
    const run = world(true, hot, 1);
    await run();
    let chunk = await run(12000n);
    expect(chunk.more).toBe(true);
    expect(chunk.needs!.integratedAt).toBe(0n);
    chunk = await run(12000n);
    expect(chunk.more).toBe(true);
    expect(chunk.needs!.integratedAt).toBe(1000n);
    // Bound the rest of the advance by the default due-work command budget.
    for (let i = 2; i < 64 && chunk.more; i++) chunk = await run(12000n);
    expect(chunk.more).toBe(false);
    expect(chunk.needs).toMatchObject({ integratedAt: 12000n, wetness: 6000, health: 0 });
  }
});

it("keeps replay vitals out of command receipts and shared summary sources", async () => {
  const run = world(true, true);
  await run();
  const { events, needs } = await run(12000n);
  const event = events.find((e) => e.eventId === needs!.illness)!;
  const shown = withoutBeliefs(event);
  expect(JSON.stringify(shown.payload)).not.toContain("playerVitals");
  const source = withoutPlayerVitals(event.payload as Record<string, unknown>);
  expect(shown.payload).toEqual(source);
  expect(shown.payloadHash).toBe(computePayloadHash(source));
  expect(JSON.stringify(source)).not.toContain("playerVitals");
  const { playerVitals, ...physical } = decodeCanonicalNode(
    (event.payload as { kernelEvent: never }).kernelEvent,
  ) as Record<string, unknown>;
  expect(playerVitals).toMatchObject([{ illness: event.eventId }]);
  expect(decodeCanonicalNode(source.kernelEvent as never)).toEqual(physical);
});

it("keeps what a character has heard on its stances out of receipts of its crossing", () => {
  const stances = {
    ended: [{ actorId: "keeper", subjectId: "gate", claimId: "shut" }],
    closed: [],
  };
  const crossing = (cargo: object) => {
    const kernelEvent = encodeCanonicalNode({ type: "place.departed", payload: { cargo } });
    const payload = { kernelEvent };
    return { type: "place.departed", payload, payloadHash: computePayloadHash(payload) };
  };
  const plain = crossing({ entities: [] });
  expect(withoutBeliefs(crossing({ entities: [], stances }))).toEqual(plain);
  expect(withoutBeliefs(plain)).toBe(plain);
});

it("resumes a stopped advance after a seller premium changes the quote", async () => {
  const market = await shop({ beliefAt: 1000n });
  for (const hot of [true, false]) {
    const run = world(true, hot, 1, market);
    await run();
    let chunk = await run(12000n);
    let steps = 1;
    for (; steps < 64 && chunk.more && !chunk.state.quoteRevisions; steps++)
      chunk = await run(12000n);
    expect(chunk.state.quoteRevisions).toEqual([
      { stockId: "stock", revision: chunk.state.revision.toString() },
    ]);
    expect(chunk.more).toBe(true);
    for (; steps < 64 && chunk.more; steps++) chunk = await run(12000n);
    expect(chunk.more).toBe(false);
    expect(chunk.state.simulationTime).toBe(12000n);
  }
});
