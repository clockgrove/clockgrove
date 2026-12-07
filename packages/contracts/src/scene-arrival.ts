import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import { validateWorldBootState } from "./scene-wire.generated.js";
import { decodeSceneWire } from "./scene-wire.js";
import {
  ContractDecodeError,
  exactKeys,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

export interface WorldBootProgress {
  readonly completed: number;
  readonly total: number;
  readonly resumeToken: string;
}

export type WorldBootState = {
  readonly requestId: string;
  readonly progress: WorldBootProgress;
} & (
  | {
      readonly state: "route_resolving";
      readonly route: string;
    }
  | {
      readonly state: "identity_resolved" | "membership_authorized" | "joining_space";
      readonly scope: BrowserScope;
    }
  | {
      readonly state: "snapshot_ready" | "critical_assets_ready";
      readonly scope: BrowserScope;
      readonly projectionRevision: bigint;
    }
  | {
      readonly state: "scene_ready";
      readonly scope: BrowserScope;
      readonly projectionRevision: bigint;
      readonly terminal: true;
    }
  | ({
      readonly state: "text_ready";
      readonly scope: BrowserScope;
      readonly projectionRevision: bigint;
      readonly terminal: true;
    } & (
      | { readonly reason: "assets_unavailable" | "renderer_unavailable" }
      // The client refused the pack's presentation data; the refusal names the field and why.
      | { readonly reason: "presentation_refused"; readonly refusal: string }
    ))
);

export function decodeWorldBootProgress(value: unknown, path = "boot.progress"): WorldBootProgress {
  const v = record(value, path);
  exactKeys(v, ["completed", "total", "resumeToken"], [], path);
  const completed = nonNegativeInteger(v.completed, `${path}.completed`);
  const total = nonNegativeInteger(v.total, `${path}.total`);
  if (completed > total) throw new ContractDecodeError(path, "completed exceeds total");
  return Object.freeze({
    completed,
    total,
    resumeToken: string(v.resumeToken, `${path}.resumeToken`),
  });
}

/** Decoding describes arrival and resumability; it grants no membership or navigation authority. */
export function decodeWorldBootState(value: unknown): WorldBootState {
  let wire: Omit<WorldBootState, "projectionRevision"> & { readonly projectionRevision?: string };
  try {
    // A client can report arrival using the bigint revision of its decoded scene.
    const input =
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      "projectionRevision" in value &&
      typeof value.projectionRevision === "bigint"
        ? { ...value, projectionRevision: value.projectionRevision.toString() }
        : value;
    wire = decodeSceneWire(validateWorldBootState, input, "boot");
  } catch (error) {
    // Keep the published refusal-field error for clients reporting presentation failures.
    if (
      typeof value === "object" &&
      value !== null &&
      "reason" in value &&
      value.reason === "presentation_refused" &&
      !("refusal" in value)
    )
      throw new ContractDecodeError("boot.refusal", "missing field");
    throw error;
  }
  const hydrated = {
    ...wire,
    progress: Object.freeze({ ...wire.progress }),
    ...("scope" in wire ? { scope: decodeBrowserScope(wire.scope) } : {}),
    ...("projectionRevision" in wire
      ? { projectionRevision: BigInt(wire.projectionRevision!) }
      : {}),
  };
  return Object.freeze(hydrated) as WorldBootState;
}
