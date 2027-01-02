import type {
  BrowserScope,
  LivingScene,
  SceneCompatibilityCode,
  SceneProjection,
} from "@clockgrove/contracts/client";
import { sameSceneScope } from "./scene-patch.js";

export interface SceneStateProjection {
  readonly intent: number;
  readonly scope: BrowserScope | undefined;
  readonly scene: LivingScene | undefined;
  readonly projection?: SceneProjection | undefined;
  readonly status:
    | "signed out"
    | "connecting"
    | "ready"
    | "degraded"
    | "unavailable"
    | "unsupported version"
    | "Authorization lost";
  /** The final incompatibility, set only with status "unsupported version". */
  readonly incompatibility?: SceneCompatibilityCode | undefined;
}
export const emptyScene: SceneStateProjection = {
  intent: 0,
  scope: undefined,
  scene: undefined,
  status: "signed out",
};
export type SceneStateProjectionEvent =
  | {
      readonly type: "replace";
      readonly intent: number;
      readonly scope: BrowserScope | undefined;
      readonly denied?: boolean;
    }
  | {
      readonly type: "snapshot";
      readonly intent: number;
      readonly scene: LivingScene;
      readonly projection?: SceneProjection | undefined;
    }
  | {
      readonly type: "recovering";
      readonly intent: number;
      readonly scene: LivingScene | undefined;
      readonly projection: SceneProjection | undefined;
    }
  | { readonly type: "failure"; readonly intent: number }
  | {
      readonly type: "incompatible";
      readonly intent: number;
      readonly code: SceneCompatibilityCode;
    }
  | { readonly type: "connecting"; readonly intent: number };

export function reduceSceneState(
  state: SceneStateProjection,
  event: SceneStateProjectionEvent,
): SceneStateProjection {
  if (event.type === "replace") {
    if (event.intent <= state.intent) return state;
    return {
      intent: event.intent,
      scope: event.scope,
      scene: undefined,
      status: event.scope ? "connecting" : event.denied ? "Authorization lost" : "signed out",
    };
  }
  if (event.intent !== state.intent || !state.scope) return state;
  if (event.type === "incompatible")
    return {
      ...state,
      scene: undefined,
      projection: undefined,
      status: "unsupported version",
      incompatibility: event.code,
    };
  // Every other stream outcome supersedes a reported incompatibility.
  const current: SceneStateProjection = { ...state, incompatibility: undefined };
  if (event.type === "connecting")
    return { ...current, scene: undefined, projection: undefined, status: "connecting" };
  if (event.type === "recovering")
    return { ...current, scene: event.scene, projection: event.projection, status: "degraded" };
  if (event.type === "failure")
    return { ...current, scene: undefined, projection: undefined, status: "unavailable" };
  if (!sameSceneScope(state.scope, event.scene)) return state;
  if (state.scene && BigInt(event.scene.revision) < BigInt(state.scene.revision)) return state;
  return { ...current, scene: event.scene, projection: event.projection, status: "ready" };
}
