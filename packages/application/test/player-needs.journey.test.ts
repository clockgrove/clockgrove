// test-tier: 0
// test-seconds: 3
// test-claim: Authenticated player care, warning receipts and absence produce replayable body facts.

import { createWorldState } from "@clockgrove/domain";
import { placeBody, recordHolder, serializeNamedRandomState, visitorsOf } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { COMFORT_SPEC, wellbeingWorld } from "../../kernel/test/wellbeing.scenario.js";
import {
  decodePartitionState,
  executeWorldCommand,
  LivePartition,
  replayPartition,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const world = await wellbeingWorld({
  ...COMFORT_SPEC,
  hunger: 0,
  wellbeing: { ...COMFORT_SPEC.wellbeing, urgentThirst: 5 },
});
const behavior = world.template.pack.pack;
const identity = (name: string) => ({
  principalId: name,
  personaId: name,
  worldMembershipId: "member-" + name,
});
const policy = {
  entrySpaceId: "zone",
  spaces: [{ id: "zone", name: "Room", description: "Room", exits: [] }],
  entities: [],
  playerNeeds: { clothing: ["coat"], diagnosis: "aid" },
  knowHow: [{ id: "aid", name: "First aid", opens: [] }],
  game: { harm: true },
};

function session(harm = true, steppedOutBody = "out") {
  const { state, schedules } = world;
  const { pose, archetypeId } = state.entities.find((e) => e.objectId === "shelter-10000")!;
  const coat = { objectId: "coat", spaceId: "zone", pose, archetypeId };
  let start = createWorldState({
    ...state,
    entities: [...state.entities, coat].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)) as never,
  });
  for (const name of ["pat", "doc", "sam"])
    start = placeBody(
      start,
      identity(name) as never,
      { kind: "joined", spaceId: "zone" as never },
      ("join-" + name) as never,
      policy,
    );
  start = recordHolder(start, "coat" as never, { kind: "persona", personaId: "pat" as never });
  const initial = createWorldState({
    ...start,
    visitors: start.visitors!.map((b) => (b.personaId === "doc" ? { ...b, knowHow: ["aid"] } : b)),
  });
  const installed = { ...policy, steppedOutBody, game: harm ? policy.game : {} };
  let document = new LivePartition({
    state: initial,
    schedules,
    randomState: serializeNamedRandomState(world.template.randomState),
  }).document;
  const journal: unknown[] = [];
  const warnings = new Map<string, string>();
  let count = 0;
  const body = (name = "pat") => visitorsOf(document.state).body(identity(name) as never)!;
  async function run(
    name: string,
    action: Record<string, unknown>,
    confirmCommandId?: string,
    type = "visitor.care",
  ) {
    const who = identity(name);
    const scope = {
      ...FIXTURE_SCOPE,
      ...who,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      spaceId: "zone",
    };
    const id = "act-" + ++count;
    const request = fixtureRequest(scope, id, []);
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const visiting = type !== "world.advance";
    const revision = document.state.revision;
    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        ...(visiting && {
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
          attribution: {
            ...request.command.attribution,
            ...(visiting && { ...who, effectiveActorId: name }),
          },
          payload: {
            schemaVersion: 1,
            ...(type === "visitor.care"
              ? { action, ...(confirmCommandId && { confirmCommandId }) }
              : action),
          },
        },
      } as never,
      {
        dueWork: { pendingWork: async () => ({}) },
        behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => installed },
        ...(visiting && { visitors: { policy: installed, contentHash: behavior.contentHash } }),
        journal: {
          executeWorldCommand: async (_: unknown, step: WorldCommandStep) => {
            append = step({
              document,
              revision,
              schedules: document.schedules,
              coveredHeadSequence: BigInt(journal.length),
              packContentHash: behavior.contentHash,
              holdings: { possessions: [], presentPersonas: [] },
              visitorAnchor: body(name).spaceId,
              warningActHash: confirmCommandId && warnings.get(confirmCommandId),
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    const result = append.stableResult as {
      status: string;
      refusal?: { code: string; actHash?: string };
      signs?: unknown;
      condition?: unknown;
    };
    if (result.refusal?.actHash) warnings.set(id, result.refusal.actHash);
    if (append.outcome === "committed") {
      document = decodePartitionState(append.state!);
      for (const event of append.events)
        journal.push({ ...structuredClone(event), partitionSequence: BigInt(journal.length + 1) });
      const replay = await replayPartition(
        scope as never,
        { state: initial, coveredPartitionSequence: 0n },
        BigInt(journal.length),
        { events: { readPartition: async () => journal } } as never,
      );
      expect(replay.state).toEqual(document.state);
    } else expect(append.events).toEqual([]);
    return { ...result, id, events: append.events };
  }
  return {
    run,
    body,
    advance: (targetTime: bigint) =>
      run("pat", { targetTime, maxInputs: 1000, maxEvents: 1000 }, undefined, "world.advance"),
  };
}

it("reports needs at resident boundaries only to the player", async () => {
  const { run, advance } = session();
  await advance(1333n);
  const check = await run("pat", { kind: "condition" });
  expect(check.condition).toMatchObject({
    hunger: 6,
    thirst: 6,
    health: 9500,
    tired: true,
    fatal: false,
  });
  expect(check.events[0]!.payload).toEqual({ action: { kind: "condition" } });
});

it("uses only worn clothing for warmth", async () => {
  const { run, body } = session();
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({ warm: false });
  expect((await run("sam", { kind: "wear", objectId: "coat" })).status).toBe("refused");
  await run("pat", { kind: "wear", objectId: "coat" });
  expect(body().needs?.worn).toEqual(["coat"]);
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({ warm: true });
  await run("pat", { kind: "remove", objectId: "coat" });
  expect(body().needs?.worn).toEqual([]);
});

it("shows illness, harm and treatment but reserves causes for diagnosis", async () => {
  const { run, advance, body } = session();
  const observe = { kind: "observe", personaId: "pat" };
  const hit = await run("pat", { kind: "injure", agree: ["harm"] });
  await advance(8000n);
  expect((await run("sam", observe)).signs).toEqual({
    worn: [],
    injured: true,
    ill: true,
    treated: false,
    dead: false,
  });
  const diagnosis = await run("doc", observe);
  expect(diagnosis.signs).toMatchObject({
    causes: { injury: hit.events[0]!.eventId, illness: body().needs!.illness },
  });
  expect(JSON.stringify(diagnosis.events[0]!.payload)).not.toContain("causes");
  const care = await run("doc", { kind: "treat", personaId: "pat" });
  expect((await run("doc", observe)).signs).toMatchObject({
    injured: false,
    ill: false,
    causes: { treatment: care.events[0]!.eventId },
  });
});

it("requires lasting consent and a fresh personal fatal warning", async () => {
  const { run, advance, body } = session();
  const lasting = { kind: "lasting", agree: ["harm", "lasting"] };
  expect((await session(false).run("pat", lasting)).refusal?.code).toBe("no-harm");
  expect((await run("pat", { kind: "lasting", agree: ["harm"] })).refusal?.code).toBe("no-consent");
  await run("pat", lasting);
  expect(body().needs?.injury?.lasting).toBe(true);
  await advance(8000n);
  const fatal = { kind: "fatal", agree: ["harm", "fatal"] };
  const first = await run("pat", fatal);
  expect(first.refusal?.code).toBe("confirmation-required");
  expect(body().needs?.diedBy).toBeUndefined();
  expect((await run("sam", fatal, first.id)).refusal?.code).toBe("invalid-input");
  await advance(9000n);
  expect((await run("pat", fatal, first.id)).refusal?.code).toBe("invalid-input");
  const warned = await run("pat", fatal);
  const died = await run("pat", fatal, warned.id);
  expect(body().needs?.diedBy).toBe(died.events[0]!.eventId);
  expect((await run("pat", {}, undefined, "visitor.leave")).refusal?.code).toBe("policy-denied");
});

it("suspends absence and resumes in the saved room", async () => {
  const { run, advance, body } = session();
  await run("pat", { kind: "step-out" });
  expect(body().spaceId).toBeNull();
  expect((await run("pat", {}, undefined, "visitor.join")).status).toBe("refused");
  await advance(1000n);
  await run("pat", { kind: "return" });
  expect(body().spaceId).toBe("zone");
  await advance(2000n);
  expect(body().needs?.hunger).toBe(5);
  expect(body("sam").needs?.hunger).toBe(10);
});

it("keeps live and following bodies exposed during absence", async () => {
  for (const mode of ["live", "follow"]) {
    const { run, advance, body } = session(true, mode);
    await run("pat", mode === "live" ? { kind: "step-out" } : { kind: "follow", personaId: "sam" });
    expect(body().steppedOut?.mode).toBe(mode);
    if (mode === "follow")
      expect(body().standing).toMatchObject({ instruction: { kind: "follow", personaId: "sam" } });
    await advance(1000n);
    expect(body().needs?.hunger).toBe(5);
    expect((await run("pat", { kind: "injure", agree: ["harm"] })).status).toBe("refused");
    await run("pat", { kind: "return" });
    expect(body().steppedOut).toBeUndefined();
    expect(body().standing).toBeUndefined();
  }
});
