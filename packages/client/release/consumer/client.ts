// A small client of the published package, type-checked against its declarations and run with
// Node by release/verify.mjs in an empty project outside the workspace. It connects to a scene
// socket fed with frames the runtime sent (test/fixtures/scene-messages.json), reads the scene,
// sends a Say and reads a run against a stub fetch, and exits non-zero on any wrong answer.
import {
  type BrowserScope,
  ContractDecodeError,
  type ConversationMessage,
  type ConversationSession,
  decodeBrowserScope,
  decodeEffectApprovalsAnswer,
  decodeEntitySelection,
  decodeMcpInstallationsAnswer,
  decodeObserverSceneMessage,
  decodeOpaqueId,
  decodeRunWalk,
  EFFECT_CONTROL_ROUTES,
  type EffectDecisionRequest,
  type EntitySelection,
  type EntitySelectionRequest,
  type EventId,
  encodeCanonicalNode,
  type LivingScene,
  MCP_ROUTES,
  type McpBindRequest,
  type MoveObjectWithinSpaceInput,
  type MoveObjectWithinSpaceResult,
  type ObjectId,
  type ProjectionSocket,
  type PublicDecisionTrace,
  type PublicRoutineCandidate,
  type RecordedWhy,
  type RecordedWhyRequest,
  type RunSummary,
  type RunView,
  type RunWalk,
  SceneProjectionClient,
  type SceneStreamStatus,
  type UsagePage,
  WorldClient,
  type WorldDirectory,
} from "@clockgrove/client";
import recorded from "./scene-messages.json" with { type: "json" };

// What clockgrove/console imports today; a missing export fails type-checking.
export type ConsoleTypes = [
  BrowserScope,
  ConversationMessage,
  ConversationSession,
  EntitySelection,
  EntitySelectionRequest,
  EventId,
  LivingScene,
  ObjectId,
  PublicDecisionTrace,
  PublicRoutineCandidate,
  RecordedWhy,
  RecordedWhyRequest,
  RunSummary,
  RunView,
  RunWalk,
  UsagePage,
  WorldDirectory,
];
const consoleValues = [
  ContractDecodeError,
  decodeBrowserScope,
  decodeEntitySelection,
  decodeRunWalk,
];

function expectEqual(label: string, actual: unknown, expected: unknown): void {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
  console.log(`${label}: ${a}`);
}
expectEqual(
  "console values",
  consoleValues.map((value) => typeof value),
  ["function", "function", "function", "function"],
);

// Connect, and read the scene the recorded frames commit.
const last = recorded.connected.frames.at(-1);
const snapshot = decodeObserverSceneMessage(JSON.parse(last ?? "null"));
const scope = decodeBrowserScope({
  tenantId: snapshot.tenantId,
  worldId: snapshot.worldId,
  timelineId: snapshot.timelineId,
  spaceId: snapshot.spaceId,
});
const sent: string[] = [];
const socket: ProjectionSocket = {
  onopen: null,
  onmessage: null,
  onclose: null,
  onerror: null,
  send: (data) => sent.push(data),
  close: () => undefined,
};
const seen: [SceneStreamStatus, LivingScene | undefined][] = [];
const scene = new SceneProjectionClient(
  scope,
  () => socket,
  (status, living) => seen.push([status, living]),
);
await scene.connect();
socket.onopen?.();
for (const frame of recorded.connected.frames) socket.onmessage?.({ data: frame });
const [status, living] = seen.at(-1) ?? [];
expectEqual(
  "scene",
  [JSON.parse(sent[0] ?? "null").type, status, living?.revision, living?.spaceId],
  ["resume", "ready", String(snapshot.projectionRevision), scope.spaceId],
);
scene.disconnect();

// Send a command and read a run, against a stub runtime.
const actorId = (living?.entities[0]?.objectId ?? "actor") as ObjectId;
const requests: string[] = [];
const move: MoveObjectWithinSpaceInput = {
  commandId: decodeOpaqueId("settle", "CommandId"),
  issuedAt: "2026-12-02T09:21:00.000Z",
  routingEpoch: "0",
  authorityEpoch: "0",
  expectedRevision: 1n,
  objectId: decodeOpaqueId("fixture.trash-can", "ObjectId"),
  pose: {
    frameId: decodeOpaqueId("frame-grove", "SpatialFrameId"),
    frameVersion: 1,
    coordinates: ["12500", "11000"],
  },
};
const answers: Record<string, unknown> = {
  "/v1/runtime/commands": encodeCanonicalNode({
    commandId: "settle",
    outcome: "committed",
    value: {
      status: "committed",
      revision: "2",
      simulationTime: "0",
      complete: true,
      eventCount: 1,
      stateHash: "a".repeat(64),
    },
    events: [],
  }),
  "/v1/runtime/say": {
    type: "public_say",
    speech: {
      type: "public_speech",
      messageId: "00000000-0000-4000-8000-000000000001",
      scope,
      speakerId: actorId,
      text: "Good morning",
      sentAt: "2026-12-02T09:21:00.000Z",
    },
    attribution: { principalId: "principal-owner", personaId: null },
  },
  "/v1/runtime/runs/inspect": {
    entry: { runId: "run-1" },
    runs: [
      {
        runId: "run-1",
        sessionId: "session-1",
        actorId,
        principalId: "principal-owner",
        personaId: "persona-1",
        activation: "conversation_message",
        inputMessageId: "m1",
        parentRunId: null,
        parentStep: null,
        rootRunId: "run-1",
        model: "scripted-fixture-v1",
        promptVersion: "v1",
        inputRevision: 1,
        status: "completed",
        outcomeCode: null,
        turn: 1,
        summary: "",
        stepCount: 0,
        startedAt: "2026-12-02T09:21:00.000Z",
        endedAt: "2026-12-02T09:21:01.000Z",
        prompt: null,
        steps: [],
      },
    ],
  },
};
const runtime: typeof fetch = async (input) => {
  const path = new URL(input instanceof Request ? input.url : input).pathname;
  requests.push(path);
  return Response.json(answers[path], { status: path in answers ? 200 : 404 });
};
const world = new WorldClient("https://world.example", { fetch: runtime });
const receipt = await world.say(
  { credential: async () => "owner-credential", scope },
  actorId,
  "Good morning",
);
expectEqual("say", "refused" in receipt ? receipt : receipt.speech.text, "Good morning");
const walk: RunWalk = decodeRunWalk(
  await (await runtime("https://world.example/v1/runtime/runs/inspect")).json(),
);
const run: RunView | undefined = walk.runs[0];
expectEqual("run", [run?.runId, run?.status, run?.actorId], ["run-1", "completed", actorId]);
expectEqual("requests", requests, ["/v1/runtime/say", "/v1/runtime/runs/inspect"]);

const settlement: MoveObjectWithinSpaceResult = await world.moveObjectWithinSpace(
  { credential: async () => "owner-credential", scope },
  move,
);
expectEqual("settlement", settlement.status === "committed" && settlement.revision, "2");
expectEqual("settlement request", requests.slice(2), ["/v1/runtime/commands"]);

// The owner controls: an effect approval and an MCP access grant, typed and decoded.
const decision: EffectDecisionRequest = {
  ...scope,
  approvalId: "approval-1",
  decision: "approved",
};
const grant: McpBindRequest = {
  ...scope,
  commandId: "command-1",
  installationId: "static",
  binding: {
    bindingId: "binding-1",
    installationId: "static",
    candidateId: "tool:search",
    schemaHash: "c".repeat(64),
    protocolVersion: "2025-11-25",
    scopeType: "world",
    scopeId: scope.worldId,
    effect: "allow",
    enabled: true,
    constraints: { callsPerTurn: 1, effectClasses: ["read"] },
  },
};
const approvals = decodeEffectApprovalsAnswer({ approvals: [] });
const installations = decodeMcpInstallationsAnswer({ installations: [] });
expectEqual(
  "owner controls",
  [
    EFFECT_CONTROL_ROUTES.includes("decide"),
    MCP_ROUTES.includes("bind"),
    decision.decision,
    grant.binding.effect,
    approvals.approvals.length,
    installations.installations.length,
  ],
  [true, true, "approved", "allow", 0, 0],
);
