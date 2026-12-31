// The whole client-facing protocol (the contracts package's client entry), so a client host depends on
// this package alone; the published package carries it compiled in.
export * from "@clockgrove/contracts/client";
export { AnswerHistory, idsShown, sameVisitor } from "./answer-history.js";
export {
  type ConvergenceState,
  initialConvergence,
  type ProjectionAction,
  type ProjectionReduction,
  type RecoveryBudget,
  type RecoveryRequest,
  reduceProjection,
} from "./convergence.js";
export {
  type CredentialProvider,
  connectionTicket,
  TICKET_RENEW_MARGIN_MS,
} from "./credentials.js";
export { livingActionChecker } from "./living-action.js";
export { type LivingRefusalCode, livingRefusalCodes } from "./living-refusals.js";
export * from "./living-turn.js";
export * from "./living-world.js";
export { type LoopbackSceneSource, loopbackTransport } from "./loopback.js";
export type { BoardRequest } from "./media-pictures.js";
export { type HearingRequest, memoryRequest, reviewRequest } from "./media-radio.js";
export { RETURN_AFTER_MS, SoundVisits } from "./media-sounds.js";
export * from "./picture-alt.js";
export * from "./picture-view.js";
export * from "./private-game-turn.js";
export * from "./private-games.js";
export * from "./reruns.js";
export { applyScenePatch, livingSceneOf, sameSceneScope } from "./scene-patch.js";
export {
  emptyScene,
  reduceSceneState,
  type SceneStateProjection,
  type SceneStateProjectionEvent,
} from "./scene-state.js";
export {
  type ProjectionSocket,
  SCENE_OLDER_SERVER_MAX_DELAY_MS,
  SCENE_OPEN_TIMEOUT_MS,
  SCENE_RECONNECT,
  SCENE_RECOVERY,
  SceneProjectionClient,
  type SceneStreamStatus,
} from "./scene-stream.js";
export type { ClientTelemetry, ClientTelemetryCategories } from "./telemetry.js";
export type { Traced, TraceOptions } from "./trace.js";
export { type SceneSocketFactory, sceneSocket, webSocketTransport } from "./transport.js";
export {
  decodeHeardSound,
  decodeMixDistance,
  decodePerformed,
  decodePrivateGameLight,
  decodeRefereeRuling,
  decodeTurnAnswer,
  decodeTurnPerson,
  decodeTurnSpeech,
  type HeardSound,
  type PrivateGameLight,
  type RefereeRuling,
  type TurnAnswer,
  type TurnPerson,
  type TurnSpeech,
} from "./turn-answer.js";
export type {
  MediaSearchResult,
  TurnMediaChoices,
  TurnMediaForm,
  TurnMediaRequest,
  TurnMediaResult,
  VisitorMediaRequest,
} from "./turn-media.js";
export {
  ConversationTurns,
  memoryTurnStore,
  type PendingTurnStore,
  type TurnHooks,
  type TurnSettled,
} from "./turns.js";
export {
  decodeVisitorCommandResult,
  decodeVisitorReceipt,
  decodeVisitorRefusal,
  type VisitorAction,
  type VisitorAnswer,
  type VisitorCommandResult,
  type VisitorExamined,
  type VisitorOutcome,
  type VisitorPreview,
  type VisitorReceipt,
  type VisitorRefusal,
  visitorRequest,
} from "./visitor-commands.js";
export * from "./why-chain.js";
export {
  ApiRefusal,
  CLIENT_RESULT_CODES,
  type MoveObjectWithinSpaceInput,
  type MoveObjectWithinSpaceResult,
  type PersonalDetailsChallenge,
  type Refused,
  type RuntimeAnswer,
  type SafetyRefusal,
  type SendTextOptions,
  type WorldAccess,
  WorldClient,
} from "./world-client.js";
export * from "./world-turn.js";
