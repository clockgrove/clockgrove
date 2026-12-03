// The contract vocabulary a client host needs, so it can depend on this package alone.
export {
  type BrowserScope,
  decodeBrowserScope,
  decodeOpaqueId,
  type FollowDisposition,
  type InfluenceReceipt,
  type LivingEntity,
  type LivingScene,
  type ObjectId,
  type SayReceipt,
  type SceneProjection,
  type SpaceId,
} from "@clockgrove/contracts";
export {
  type ConvergenceState,
  initialConvergence,
  type ProjectionAction,
  type ProjectionReduction,
  type RecoveryBudget,
  type RecoveryRequest,
  reduceProjection,
} from "./convergence.js";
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
  SCENE_RECONNECT,
  SCENE_RECOVERY,
  SceneProjectionClient,
  type SceneStreamStatus,
} from "./scene-stream.js";
export type { ClientTelemetry, ClientTelemetryCategories } from "./telemetry.js";
export { type SceneSocketFactory, sceneSocket, webSocketTransport } from "./transport.js";
export {
  ConversationTurns,
  memoryTurnStore,
  type PendingTurnStore,
  type TurnHooks,
  type TurnSettled,
} from "./turns.js";
export {
  ApiRefusal,
  type Refused,
  type RuntimeAnswer,
  type WorldAccess,
  WorldClient,
} from "./world-client.js";
