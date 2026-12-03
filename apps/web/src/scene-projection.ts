import type { SceneStateProjection } from "@clockgrove/client";
import type {
  ObjectId,
  PlaceholderPresentation,
  SceneCompatibilityCode,
} from "@clockgrove/contracts";
import type { LookedScene } from "./scene-look.js";

/** Renderer-neutral resource choices; object IDs remain the lookup identity. */
export interface SceneMaterial {
  readonly resource: string;
  readonly animation: string;
  readonly label: string;
  readonly delivery?: import("@clockgrove/assets/presentation").SceneMaterialDelivery;
}
export interface SceneEntityPresentation {
  readonly placeholder: PlaceholderPresentation;
  readonly material?: SceneMaterial;
}

/** Resolve presentation bindings once for the current authorized semantic objects. */
export function scenePresentations(
  projection: Pick<LookedScene, "entities" | "presentationBindings">,
): ReadonlyMap<ObjectId, SceneEntityPresentation> {
  const bindings = new Map(
    projection.presentationBindings.map((binding) => [binding.objectId, binding]),
  );
  const presentations = new Map<ObjectId, SceneEntityPresentation>();
  for (const entity of projection.entities) {
    const binding = bindings.get(entity.objectId);
    const presentation: SceneEntityPresentation = {
      placeholder: entity.presentation,
      ...(binding
        ? {
            material: {
              resource: binding.assetId,
              animation: binding.animationFamily,
              label: binding.accessibilityLabel,
              ...(binding.material === undefined ? {} : { delivery: binding.material }),
            },
          }
        : {}),
    };
    presentations.set(entity.objectId, presentation);
  }
  return presentations;
}

/** What each compatibility code names as unsupported. */
export const incompatibilityNames: Readonly<Record<SceneCompatibilityCode, string>> = {
  unsupported_protocol_version: "scene protocol",
  unsupported_projection_version: "projection",
  unsupported_asset_manifest_version: "asset-manifest",
  unsupported_client_version: "client",
  unsupported_material_version: "material",
};
export function sceneStatusText(state: SceneStateProjection): string {
  if (state.status === "Authorization lost") return "unavailable. Authorization lost";
  if (state.status === "degraded") return "degraded. Recovering committed scene";
  if (state.incompatibility)
    return `unsupported ${incompatibilityNames[state.incompatibility]} version`;
  return state.status;
}
