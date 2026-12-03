import { decodeSceneProjection } from "../../../packages/contracts/src/index.js";
import { ThreeWorldSceneAdapter, type QualityTier } from "../../../apps/web/src/renderer.js";
import { occlusionText } from "../../../apps/web/src/world-scene-adapter.js";
import { FLASHBACK_PIP_LIMITS } from "../../../apps/web/src/quality-tier.js";
import { worldShell } from "../../../apps/web/src/shell.js";
import { decodeWorldPresentations } from "../../../apps/web/src/scene-look.js";
import { diagnostics, fixtureContent } from "./content.js";
import committed from "./snapshot.json";

const parent = document.querySelector<HTMLElement>("#scene")!;
const status = document.querySelector<HTMLElement>("#status")!;
const params = new URLSearchParams(location.search);
const reports: unknown[] = [];
// The page's world presentation: its pack carries materials, so the client lights the scene; a
// snapshot naming the `-lantern` pack also places a lantern at the marker.
const record = (id: string, effects: unknown[]) => ({
  presentation: {
    presentationVersion: 1, assetManifestVersion: 2, pack: { id, version: "1.0.0" }, bindings: [], effects,
  },
  drawable: [], materials: {},
  activity: { families: [], moving: "walk", shelter: "shelter", arrived: "eat", seeking: "sniff" },
});
const presentations = decodeWorldPresentations({ presentationVersion: 1, presentations: [
  record("fixture-renderer", []),
  record("fixture-renderer-lantern", [
    { role: "lantern", assetId: "fixture-lamp", animationFamily: "static", objectId: "object-fixture" },
  ]),
] });
let snapshot = { ...decodeSceneProjection(committed), pack: { id: "fixture-renderer", version: "1.0.0" } };
const content = params.get("content") === "none" ? undefined : fixtureContent({
  lighting: params.has("lighting"),
  occlusion: params.has("occlusion"),
  failure: params.get("failure") ?? undefined,
  // Decision: cap this fixture-only stress knob at 50ms; 40ms exceeds the product's 33.4ms budget.
  workMs: Math.min(50, Math.max(0, Number(params.get("workMs") ?? 0))),
});
const unavailable: string[] = [];
const create = (): ThreeWorldSceneAdapter => {
  const created: ThreeWorldSceneAdapter = new ThreeWorldSceneAdapter(parent, () => {
    created.loadSnapshot(snapshot);
    status.textContent = "Scene ready";
    document.body.dataset.ready = "true";
  }, (reason) => {
    // As the shell does (apps/web/src/scene.tsx): release the canvas and keep the snapshot for a retry.
    created.destroy();
    unavailable.push(reason);
    status.textContent = "Canvas unavailable";
  }, (point) => {
    reports.push(point);
    // Match the client measurement ring: retain only the latest 512 observations.
    if (reports.length > 512) reports.shift();
    // Issue 273: `?pip` runs the renderer as a flashback's picture-in-picture does, with its limits.
  }, content, params.has("pip") ? FLASHBACK_PIP_LIMITS : undefined, presentations);
  return created;
};
// #266: the page offers selection and writes the text path's line naming who is hidden, as the shell does.
const occlusion = document.querySelector<HTMLElement>("#occlusion")!;
const wire = (created: ThreeWorldSceneAdapter) => {
  if (params.has("occlusion")) created.onIntent(({ objectId }) => created.setSelection(objectId));
  created.onOcclusion((reveal) => {
    const entity = reveal && snapshot.entities.find((candidate) => candidate.objectId === reveal.objectId);
    occlusion.textContent = reveal && entity ? occlusionText(entity.presentation.label, reveal.behind) : "";
  });
  return created;
};
let adapter = wire(create());

const setEnvironment = (timeMs: bigint | number, rainIntensity: number) => {
  const simulationTime = typeof timeMs === "bigint" ? timeMs : BigInt(Math.round(timeMs));
  snapshot = { ...snapshot, simulationTime, weather: { rainIntensity } };
  adapter.loadSnapshot(snapshot);
};
const setReducedMotion = (value: boolean) => adapter.setReducedMotion(value);
const setQuality = (value: QualityTier) => adapter.setQuality(value);
const internal = () => adapter as any;
const api = {
  get adapter() { return adapter; },
  diagnostics,
  reports,
  unavailable,
  /** Build a new renderer on the same parent from the retained snapshot, as the shell's retry does. */
  retry() {
    adapter.destroy();
    adapter = wire(create());
  },
  get snapshot() { return snapshot; },
  setEnvironment,
  setReducedMotion,
  setQuality,
  setContentLights(enabled: boolean) {
    for (const source of diagnostics.lightSources ?? []) source.intensity = enabled ? 60000 : 0;
    internal().updateContent(0);
    internal().dirty = true;
  },
  /** #266: only the first (key) lamp shines, at `position` in metres; no argument restores all ten. */
  setKeyLamp(position?: [number, number, number]) {
    (diagnostics.lightSources ?? []).forEach((source: any, index: number) => {
      source.position = (index === 0 && position) || [-4, 2, 8];
      source.intensity = position && index > 0 ? 0 : 60000;
    });
    internal().updateContent(0);
    internal().dirty = true;
  },
  setContentShadows(enabled: boolean) {
    if (diagnostics.shadowCaster) diagnostics.shadowCaster.castShadow = enabled;
    internal().dirty = true;
  },
  capture() {
    if (internal().composer) internal().composer.render();
    else internal().renderer.render(internal().scene, internal().camera);
    return internal().renderer.domElement.toDataURL("image/png");
  },
  setContentAnchor(x: number, y: number) { diagnostics.setAnchor(x, y); },
  select(objectId?: string) { adapter.setSelection(objectId as any); },
  /** Move the projected marker to frame metres (x, y), as a committed move would. */
  moveMarker(x: number, y: number) {
    const coordinates = [String(Math.round(x * 100)), String(Math.round(y * 100)), "0"];
    snapshot = { ...snapshot, entities: snapshot.entities.map((entity) =>
      ({ ...entity, pose: { ...entity.pose, coordinates } })) };
    adapter.loadSnapshot(snapshot);
  },
  setModelAnchor(x: number, y: number) { diagnostics.setModelAnchor(x, y); },
  setDepthEnabled(enabled: boolean) {
    if (!diagnostics.sprite) return;
    diagnostics.sprite.material.depthNode = enabled
      ? diagnostics.sprite.userData.depthNode
      : null;
    diagnostics.sprite.material.needsUpdate = true;
    internal().dirty = true;
  },
  setNormalEnabled(enabled: boolean) {
    if (!diagnostics.sprite) return;
    diagnostics.sprite.material.normalMap = enabled ? diagnostics.normalMap : null;
    diagnostics.sprite.material.needsUpdate = true;
    internal().dirty = true;
  },
  destroy() { adapter.destroy(); },
};
(globalThis as any).fixtureRenderer = api;

document.querySelector<HTMLSelectElement>("#clock")!.onchange = (event) => {
  setEnvironment(Number((event.target as HTMLSelectElement).value), snapshot.weather.rainIntensity);
};
document.querySelector<HTMLInputElement>("#time")!.oninput = (event) => {
  setEnvironment(Number((event.target as HTMLInputElement).value), snapshot.weather.rainIntensity);
};
document.querySelector<HTMLInputElement>("#rain")!.onchange = (event) => {
  setEnvironment(snapshot.simulationTime, (event.target as HTMLInputElement).checked ? 9000 : 0);
};
document.querySelector<HTMLInputElement>("#motion")!.onchange = (event) => {
  setReducedMotion((event.target as HTMLInputElement).checked);
};
document.querySelector<HTMLSelectElement>("#quality")!.onchange = (event) => {
  setQuality((event.target as HTMLSelectElement).value as QualityTier);
};
globalThis.addEventListener("pagehide", () => adapter.destroy(), { once: true });

const zoom = document.querySelector<HTMLInputElement>("#zoom")!;
zoom.min = String(worldShell.scene.camera?.minZoom ?? 0.75);
zoom.max = String(worldShell.scene.camera?.maxZoom ?? 2);
zoom.oninput = () => {
  if (!internal().camera) return;
  adapter.setCamera({
    x: internal().camera.position.x,
    y: -internal().camera.position.y,
    zoom: Number(zoom.value),
  });
};
