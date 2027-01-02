// test-tier: 0
// test-seconds: 1
// test-claim: Only heard plans travel through two separate meetings, weighted at each hop. A trusted detour preserves the round through replay and cancellation.
import {
  type BeliefRevisedPayload,
  decodeBeliefRevised,
  type PlanClaim,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  type BeliefHistoryRevision,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  executeWorldKernel,
  LiveWorld,
  perceiveVisitorSpeech,
  perceiveWorldCognition,
  planIdOf,
  reviseWorldBeliefs,
  type WorldKernelInput,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { GROUND, movementInput, mover, spatialFixture } from "./spatial.scenario.js";

const actors = ["drover", "tinker", "baker"];
const plan: PlanClaim = {
  who: "Hermit",
  what: "light the beacon",
  placeId: "yard",
  at: 3000,
  status: "planned",
};
const senses: WorldPerceptionPolicy = {
  actors,
  policyVersion: "ears@1",
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "sound", range: 1000 }],
    attention: [],
    access: [],
    occlusions: [],
    viewers: [],
    subscribers: [],
  },
};
const room = (...ids: string[]) =>
  spatialFixture(ids.map((id) => mover(id, [0n, 0n], { conversationMode: "cognitive" })));
it("passes the report only from a witness, then resumes the interrupted round", async () => {
  const first = await room("drover", "tinker");
  const second = await room("tinker", "baker");
  const { worldId, timelineId } = first.partition.state;
  const history: BeliefHistoryRevision[] = [];
  const fold = { policy: DEFAULT_BELIEF_POLICY, history, scope: { worldId, timelineId } };
  const say = (
    observerId: string,
    status: PlanClaim["status"],
    modality: "sound" | "sight" = "sound",
    strangerTrust = 5000,
  ) => {
    const id = "visitor-" + status;
    const heard = perceiveVisitorSpeech(
      first.partition.state,
      {
        eventId: id,
        commandId: id,
        spaceId: "zone",
        observers: [{ observerId, modality, reasonCode: "space-contents" }],
        planNews: { speakerId: "guest", plan: { ...plan, status } },
      },
      senses,
    );
    return reviseWorldBeliefs(heard, fold, {
      policy: { ...DEFAULT_RELATIONSHIP_POLICY, strangerTrust },
      history: [],
    }).revisions;
  };
  const tell = (base: WorldKernelInput, effectiveActorId: string, recipientId: string) => {
    if (base.input.kind !== "command") throw new Error("expected command");
    const command = {
      ...base.input.command,
      attribution: { ...base.input.command.attribution, effectiveActorId },
    };
    const attributed = {
      ...base,
      planBeliefs: history.map((h) => h.payload),
      attribution: { ...base.attribution, effectiveActorId },
      input: { kind: "command" as const, command },
    };
    const commandId = "tell-" + recipientId;
    const result = executeWorldKernel(
      movementInput(
        attributed,
        "social.tell",
        { schemaVersion: 1, recipientId, subjectId: planIdOf(plan), relation: "plan", plan },
        commandId,
      ),
      { mode: "test" },
    );
    if (!result.ok) return result.error.code;
    const events = result.result.events.map((kernelEvent) => ({
      kernelEvent,
      eventId: kernelEvent.eventId,
      commandId,
    }));
    const { perceptions } = perceiveWorldCognition(base.partition.state, events, senses);
    history.push(...reviseWorldBeliefs(perceptions, fold).revisions);
    return events.map((e) => e.kernelEvent.type);
  };
  expect(say("drover", "planned", "sound", 0)).toEqual([]);
  expect(say("drover", "planned", "sight")).toEqual([]);
  expect(tell(first, "drover", "tinker")).toBe("precondition-failed");
  history.push(...say("drover", "planned"));
  expect(tell(first, "drover", "tinker")).toEqual(["social.told"]);
  expect(tell(second, "tinker", "baker")).toEqual(["social.told"]);
  expect(history.map((h) => decodeBeliefRevised(h.payload))).toMatchObject([
    { confidence: 3750, plan: { ...plan, tellerId: "guest" } },
    { confidence: 1875, plan: { ...plan, tellerId: "drover" } },
    { confidence: 937, plan: { ...plan, tellerId: "tinker" } },
  ]);
  const base = await room(...actors);
  const named = (id: string) => ({ id, name: id, description: id });
  const spaces = ["zone", "yard"].map((id) => ({
    ...named(id),
    exits: [{ name: "across", to: id === "zone" ? "yard" : "zone" }],
  }));
  const map = {
    entrySpaceId: "zone",
    spaces,
    entities: actors.map(named),
    spaceDefinitions: spaces.map(({ id }) => ({
      id,
      version: 1,
      parent: null,
      frame: { frameId: GROUND },
    })),
    carrying: true,
    mobility: {
      acceptsGifts: [],
      archetypes: [{ id: "fixture.object", mobility: "world" }],
      bindings: [
        {
          policyId: "open",
          policyVersion: "1",
          scopeType: "world",
          scopeId: "world",
          rules: { moveWithinSpace: "allow", crossSpace: "allow" },
        },
      ],
    },
    residentRounds: actors.map((actorId) => ({
      actorId,
      startSpaceId: "zone",
      intervalMs: 1000,
      ...(actorId !== "drover" && { attendAtConfidence: 1000 }),
      steps: [{ kind: "inspect" }],
    })),
  } as const;
  const advance = (targetTime: bigint, planBeliefs: BeliefRevisedPayload[]) => {
    const input = movementInput(base, "world.advance", {
      schemaVersion: 1,
      targetTime,
      maxInputs: 1024,
      maxEvents: 100,
    });
    const outcome = executeWorldKernel(
      { ...input, planBeliefs, search: { map } } as WorldKernelInput,
      { mode: "test" },
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    const replay = LiveWorld.from(base.partition.state);
    for (const e of outcome.result.events) replay.replay(e);
    expect(replay.state).toEqual(outcome.result.state);
    return outcome.result;
  };
  const held = history.map((h) => h.payload);
  const at = advance(3000n, held);
  const present = (result: typeof at) =>
    result.state.entities.filter((e) => e.spaceId === "yard").map((e) => e.objectId);
  expect(present(at)).toEqual(["tinker"]);
  expect(advance(3000n, held).events).toEqual(at.events);
  expect(present(advance(3000n, []))).toEqual([]);
  const later = advance(5000n, held);
  expect(present(later)).toEqual([]);
  expect(later.state.residentRounds?.find((c) => c.actorId === "tinker")?.nextAt).toBeNull();
  const cancelled = say("tinker", "cancelled");
  expect(cancelled[0]?.payload.plan?.status).toBe("cancelled");
  expect(
    present(
      advance(
        3000n,
        cancelled.map((h) => h.payload),
      ),
    ),
  ).toEqual([]);
});
