import {
  decodeSceneMaterialDelivery,
  type SceneMaterialDelivery,
} from "@clockgrove/assets/presentation";
import { applyScenePatch } from "@clockgrove/client";
import type {
  ObjectId,
  ScenePatch,
  SceneProjection,
  SceneTransientCue,
  WorldObjectId,
} from "@clockgrove/contracts";
import { metresPerUnit } from "@clockgrove/contracts";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import {
  float,
  lightPosition,
  pass,
  positionWorld,
  shadowPositionWorld,
  smoothstep,
  uniform,
  uv,
  vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import {
  type DeviceProfile,
  type QualityTier,
  softwareIdentity,
  startingTier,
  TARGET_FLOOR,
  TIERS,
  TierGovernor,
  tierCeiling,
} from "./quality-tier.js";
import {
  type AtlasTextureFormat,
  atlasTextureLoader,
  type ContentFailure,
  contentLoaders,
  disposeContent,
  floorDepth,
  loadModel,
  materialTextures,
  type RendererContent,
  type RendererContentInstance,
  rendererLibrary,
  rendererNodes,
  sceneDepth,
  validateContent,
  validateContentLighting,
} from "./renderer-content.js";
import { type LookedScene, lookScene, type WorldPresentation } from "./scene-look.js";
import { clearsSilhouette, type OcclusionMetrics, SceneOcclusion } from "./scene-occlusion.js";
import { worldShell } from "./shell.js";
import { worldPresentations } from "./world-presentation.js";
import {
  CLOSE_RANGE_ZOOM,
  cyclePick,
  framePosition,
  INTERPOLATION_MS,
  isNight,
  MATERIAL_DELIVERY_BUDGET,
  materialPageCost,
  movement,
  objectSurfacePoint,
  type PickCycle,
  pickOrder,
  poseMetres,
  type SceneIntent,
  type SceneOcclusionReveal,
  type ScenePlacement,
  selectMaterialRendition,
  shownEffects,
  surfaceLook,
  type WorldSceneAdapter,
} from "./world-scene-adapter.js";

interface AtlasFrame {
  /** Set when the frame continues the strip on a later page; otherwise on the listing page. */
  readonly atlasId?: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
interface AtlasAnimation {
  readonly material?: SceneMaterialDelivery;
  readonly density?: number;
  readonly assetId: string;
  readonly animationFamily: string;
  readonly anchor: { readonly x: number; readonly y: number };
  readonly footprint: { readonly width: number; readonly depth: number };
  readonly frames: readonly AtlasFrame[];
  readonly durationMs: number | null;
}
/** A PNG page is an image texture; a KTX2 page is a CompressedTexture of transcoded blocks. */
type PageTexture = THREE.Texture<{ readonly width: number; readonly height: number }>;
/** A reviewed animation whose frames each hold the page texture their rect indexes. */
interface AtlasEntry extends Omit<AtlasAnimation, "frames"> {
  readonly frames: readonly (AtlasFrame & { readonly texture: PageTexture })[];
}
interface AtlasPage {
  readonly image: HTMLImageElement;
  readonly animations: readonly AtlasAnimation[];
}
interface Visual {
  readonly placement: ScenePlacement;
  readonly footprint: { readonly width: number; readonly depth: number };
  readonly anchor: { readonly x: number; readonly y: number };
  readonly height: number;
  readonly label: string;
}
type LitMaterial = THREE.MeshStandardNodeMaterial | THREE.MeshLambertNodeMaterial;
type SurfaceMaterial = LitMaterial | THREE.MeshBasicNodeMaterial | THREE.LineBasicNodeMaterial;
type Native =
  | THREE.Mesh<THREE.BufferGeometry, SurfaceMaterial>
  | THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicNodeMaterial>;
interface Drawn {
  visual: Visual;
  readonly body: Native;
  readonly shadow: Native;
  readonly key: string | undefined;
}
export interface SceneMetrics {
  firstRenderMs: number | undefined;
  patchMs: number;
  readonly frameMs: number[];
  entityCount: number;
  effectCount: number;
  /** Every texture except the world's atlas pages: render targets, generated and content textures. */
  textureBytes: number;
  /** The atlas page textures: each listed page and each selected material page, once. */
  atlasTextureBytes: number;
  /** How material pages upload: a compressed format this device samples, else PNG as RGBA8. */
  materialTextureFormat: AtlasTextureFormat | "png" | undefined;
  /** Material pages loaded from their PNG because the compressed page failed to load or transcode. */
  materialTextureFallbacks: number;
  contentStatus: "none" | "loading" | "ready" | "failed";
  contentFailure: ContentFailure | undefined;
  contentFailures: number;
  contentObjects: number;
  contentUpdateMs: number;
  contentLights: number;
  shadowMaps: number;
  shadowTextureBytes: number;
  /** #266: 1 when the key lamp casts a shadow map (high tier, content opted in), else 0. */
  lampShadowMaps: number;
  /** #266: contact shapes showing the lamp stand-in shadow (a key lamp without a lamp map). */
  lampStandIns: number;
  /** Contact shapes drawn: one per projected body and one per content contact descriptor (#266). */
  contactShadows: number;
  /**
   * #267: surface zones drawn; close-range decals drawn, zero while the camera is below
   * CLOSE_RANGE_ZOOM and the decal group is hidden; and decals the tier's budget withheld.
   */
  surfaceZones: number;
  surfaceDecals: number;
  surfaceDecalsWithheld: number;
  /** #266: the selected character's occlusion and reveal. */
  readonly occlusion: OcclusionMetrics;
}
export type RendererMeasurement =
  | {
      readonly name: "renderer_content";
      readonly category: "ready" | ContentFailure;
      readonly value: number;
    }
  | {
      readonly name: "scene_apply_ms";
      readonly category: "snapshot" | "patch";
      readonly value: number;
    }
  | {
      readonly name: "dropped_cues";
      readonly category: "expired" | "unknown_entity" | "duplicate";
      readonly value: number;
    }
  | { readonly name: "frame_ms"; readonly category: "p95"; readonly value: number }
  | {
      readonly name: "asset_cache";
      readonly category: "loaded" | "failed";
      readonly value: number;
      readonly assetHash?: string;
    }
  | {
      readonly name: "client_errors";
      readonly category: "asset" | "context_lost";
      readonly value: number;
    };
export type RendererReport = (point: RendererMeasurement) => void;
export type { QualityTier } from "./quality-tier.js";
/**
 * Issue 273: what a second renderer (the flashback's picture-in-picture) is held to, so it adds no
 * more than its declared budget: a tier ceiling for its own governor, a cap on its pixel ratio, and
 * `stillFrames`, which draws only when what it shows changes (a snapshot, a resize, a tier, content
 * becoming ready), never once per animation frame for world content that holds still.
 */
export interface RendererLimits {
  readonly tierCeiling?: QualityTier;
  readonly maxPixelRatio?: number;
  readonly stillFrames?: boolean;
}

/** #184: output caps reserve texture headroom inside 16/64/192 MiB tier ceilings.
 * Renderer policy, based on #67's tier split. Emission is linear RGB luminance, before grading. */
export const SCENE_QUALITY = {
  low: {
    contentLights: 2,
    shadowMaps: 0,
    shadowMapSize: 0,
    lampShadowMaps: 0,
    lampShadowMapSize: 0,
    renderScale: 0.5,
    maxOutputPixels: 512_000,
    textureBytes: 16 * 1024 * 1024,
    rain: 0,
    bloomScale: 0,
    bloomStrength: 0,
    reflections: false,
    wind: false,
  },
  medium: {
    contentLights: 4,
    shadowMaps: 1,
    shadowMapSize: 512,
    lampShadowMaps: 0,
    lampShadowMapSize: 0,
    renderScale: 1,
    maxOutputPixels: 1_000_000,
    textureBytes: 64 * 1024 * 1024,
    rain: 64,
    bloomScale: 0.5,
    bloomStrength: 0.08,
    reflections: false,
    wind: true,
  },
  high: {
    contentLights: 8,
    shadowMaps: 2,
    shadowMapSize: 1024,
    // #266: held at 0 until the owner's quality lab measures the map's frame cost (setLampShadowTrial).
    lampShadowMaps: 0,
    lampShadowMapSize: 256,
    renderScale: 1,
    maxOutputPixels: 3_000_000,
    textureBytes: 192 * 1024 * 1024,
    rain: 192,
    bloomScale: 1,
    bloomStrength: 0.12,
    reflections: true,
    wind: true,
  },
} as const;
/** Decision: warm sources stay below 0.45 linear luminance; ACES exposure 1 and modest bloom retain hue. */
export const EMISSIVE_LUMINANCE = { min: 0, max: 0.45 } as const;
const ATLASES = worldShell.scene.atlases;
/** The reviewed output's page index (packages/assets ATLAS_INDEX). */
const ATLAS_INDEX = "atlases.json";
const WIDTH = 640,
  HEIGHT = 400;
const CAMERA_DISTANCE = 10000;
const FLOOR_TILT = Math.PI / 3;
/**
 * Decals and a sprite's floor-lying pixels sit this far toward the camera so they never share the
 * depth-writing ground's plane. Orthographic depth is linear: a 24-bit buffer over the camera's
 * 20,000-unit near/far span resolves 0.0012 units, so 0.5 is about 400 steps, while it is only
 * 46 mm of world depth (0.5 / 6.25√3 m), under one 80 mm sprite pixel.
 */
const FLOOR_DECAL_LIFT = 0.5;
/**
 * A sprite's quad: 4×4 cells as before, plus a row at its anchor (y = 0) when the anchor falls
 * inside it. Every pixel row is kept; rows below the anchor lie on the tilted floor (√3 of depth
 * per unit down the screen), and the whole quad is lifted FLOOR_DECAL_LIFT off the floor.
 */
function spriteGeometry(
  width: number,
  height: number,
  anchor: { x: number; y: number },
): THREE.BufferGeometry {
  const top = anchor.y,
    bottom = anchor.y - height,
    columns = 5;
  const rows = Array.from({ length: 5 }, (_, i) => top - (i * height) / 4);
  if (bottom < 0 && top > 0 && !rows.includes(0)) rows.push(0);
  rows.sort((a, b) => b - a);
  const position: number[] = [],
    normal: number[] = [],
    uv: number[] = [],
    index: number[] = [];
  for (const y of rows)
    for (let c = 0; c < columns; c++) {
      position.push(
        -anchor.x + (c * width) / 4,
        y,
        Math.max(0, -y) * Math.sqrt(3) + FLOOR_DECAL_LIFT,
      );
      normal.push(0, 0, 1);
      uv.push(c / 4, (y - bottom) / height);
    }
  for (let r = 0; r < rows.length - 1; r++)
    for (let c = 0; c < columns - 1; c++) {
      const a = r * columns + c,
        b = a + columns;
      index.push(a, b, a + 1, b, b + 1, a + 1);
    }
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(index);
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normal, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  return geometry;
}
const PX_PER_METRE = 12.5; // Issue 813: reviewed sprites use 80 mm per pixel.
/**
 * #266 grounding, the same on every tier: an analytic contact shape on the floor under each body,
 * a tight core where the body meets the floor (opacity 0.3 fading out by 45% of the radius) over a
 * wider ambient halo (0.22 fading from 25% of the radius to the rim), so the centre reaches 0.52.
 * Presentation decisions; the footprint sets the radius as before.
 */
const CONTACT = { core: 0.3, coreRadius: 0.45, halo: 0.22, haloStart: 0.25 } as const;
const contactRadius = uv().sub(0.5).mul(2).length();
const CONTACT_OPACITY = float(CONTACT.core)
  .mul(smoothstep(0, CONTACT.coreRadius, contactRadius).oneMinus())
  .add(float(CONTACT.halo).mul(smoothstep(CONTACT.haloStart, 1, contactRadius).oneMinus()));
/**
 * #266: a body is a card standing for a body of footprint depth D, so its own silhouette in the set's
 * shadow map lies within D/2 of the card. Its received-shadow lookup moves toward the key light (the
 * brightest shadow-casting light) by D/2, at least this many metres, in scene units, so it is the
 * same on every tier and zoom. Moving along the light keeps the lookup over the body's own floor
 * point: a shadow crossing the floor at its feet falls on it. 0.5 m is 6.25 units, at least 1.4
 * medium texels at the widest view (#184 sizes: 512 px over the view's diagonal + 128), covering the
 * PCF kernel's own-card depth step for a light within about 45 degrees of the card's normal.
 */
const BODY_SHADOW_MIN_LIFT_METRES = 0.5;
/**
 * #266: the cheap stand-in for a lamp's cast shadow where no lamp map is held: a soft dark streak
 * from each contact shape, away from the key lamp's floor point, 1 to 3 contact spans long (longer
 * as the lamp sinks toward the floor), as dark as the contact's core scaled by (1 - d/range)².
 */
const STAND_IN = { strength: CONTACT.core, minLength: 1, maxLength: 3, width: 0.6 } as const;
const STAND_IN_SHAPE = smoothstep(0, 1, uv().x)
  .oneMinus()
  .mul(smoothstep(0, 1, uv().y.sub(0.5).abs().mul(2)).oneMinus());
const FLOOR_NORMAL_Y = Math.sin(FLOOR_TILT),
  FLOOR_NORMAL_Z = Math.cos(FLOOR_TILT);
/** #266: a key lamp's cube map, 256 px a face, 12 B/px as the sky's maps are reserved. */
const lampMapBytes = (size: number) => 6 * size ** 2 * 12;
const NO_CONTACTS: readonly never[] = [];
const ZOOM = {
  min: worldShell.scene.camera?.minZoom ?? 0.75,
  max: worldShell.scene.camera?.maxZoom ?? 2,
};
const PAN_MARGIN_PX = 160; // Existing Wave 4 camera contract: twice the reviewed kit sprite.
const DRAG_PX = 4,
  PICK_PX = { mouse: 12, touch: 24 }; // docs/scene.md interaction decisions.
const CUE_KEYS = 64,
  CUE_MS = 2 * INTERPOLATION_MS;
const FRAME_SAMPLES = 120; // #67 uses 120 measured frames; telemetry stays bounded.
const FRAME_BUDGET_MS = 33.4; // scene-budgets.json's supported 30 fps floor.
/** Largest minimum target is medium's 32² pixels; 54 B/px bounds all tier targets. */
const MIN_TARGET_BYTES = 55_296;
const ATLAS_REFETCHES = 1; // One cache-bypassing retry, then the text path.
const SAGE = worldShell.scene.accent,
  PANEL = worldShell.scene.panel,
  TEXT = worldShell.scene.text;
const REBOUND_EVENTS = ["pointerdown", "pointerover"] as const;
/** Canvas labels draw on their own layer, so a reduced-resolution scene pass never scales their text. */
const LABEL_LAYER = 1;

/**
 * The label layer at the canvas's own resolution over a transparent clear: the scene's opaque
 * background colour is held back for this pass only, so the composite keeps every scene pixel the
 * labels do not cover.
 */
/**
 * #266: the key lamp's shadow node. A body's received-shadow lookup moves toward the lamp itself (by
 * the body's lift), not along the sky key's direction, so a lamp on either side of the card never
 * finds the card in its own map. Set meshes keep Three's default lookup.
 */
class LampShadowNode extends THREE.PointShadowNode {
  override setupShadowPosition(builder: THREE.NodeBuilder): void {
    const lift = (builder.material?.userData as { shadowLift?: unknown } | undefined)?.shadowLift;
    if (typeof lift !== "number") {
      super.setupShadowPosition(builder);
      return;
    }
    shadowPositionWorld.assign(
      positionWorld.add(lightPosition(this.light).sub(positionWorld).normalize().mul(lift)),
    );
  }
}
class LabelPass extends THREE.PassNode {
  override updateBefore(frame: THREE.NodeFrame): boolean | undefined {
    const scene = this.scene as THREE.Scene;
    const renderer = frame.renderer;
    const background = scene.background;
    const alpha = renderer?.getClearAlpha();
    scene.background = null;
    renderer?.setClearAlpha(0);
    try {
      return super.updateBefore(frame);
    } finally {
      scene.background = background;
      if (alpha !== undefined) renderer?.setClearAlpha(alpha);
    }
  }
}
const iso = (at: Pick<ScenePlacement, "x" | "y" | "elevation">): [number, number] => [
  (at.x + at.y) * PX_PER_METRE,
  ((at.x - at.y) * PX_PER_METRE) / 2 - at.elevation * PX_PER_METRE,
];
interface Motion {
  readonly fromX: number;
  readonly fromY: number;
  readonly x: number;
  readonly y: number;
  readonly start: number;
  /** Depth above the floor under the mesh; z follows the floor as the mesh moves. */
  readonly lift?: number;
}
interface Cue {
  readonly mesh: Native;
  readonly end: number;
  readonly start: number;
  readonly y: number;
}

/** Lit quads in an orthographic 3D scene; canonical projection data alone determines the light rig. */
export class ThreeWorldSceneAdapter implements WorldSceneAdapter {
  private readonly occlusion = new SceneOcclusion(SAGE);
  readonly metrics: SceneMetrics = {
    firstRenderMs: undefined,
    patchMs: 0,
    frameMs: [],
    entityCount: 0,
    effectCount: 0,
    textureBytes: 0,
    atlasTextureBytes: 0,
    materialTextureFormat: undefined,
    materialTextureFallbacks: 0,
    contentStatus: "none",
    contentFailure: undefined,
    contentFailures: 0,
    contentObjects: 0,
    contentUpdateMs: 0,
    contentLights: 0,
    shadowMaps: 0,
    shadowTextureBytes: 0,
    lampShadowMaps: 0,
    lampStandIns: 0,
    contactShadows: 0,
    surfaceZones: 0,
    surfaceDecals: 0,
    surfaceDecalsWithheld: 0,
    occlusion: this.occlusion.metrics,
  };
  private content: RendererContentInstance | undefined;
  private readonly contentAbort = new AbortController();
  private readonly contentLoaderDisposers = new Set<() => void>();
  private contentTime = 0;
  private contentLights: THREE.PointLight[] = [];
  private contentContacts: Native[] = [];
  /** The brightest admitted content light: the only one that casts character and set shadows (#266). */
  private keyLamp: THREE.PointLight | undefined;
  /** #266: the quality lab's lamp-map trial (setLampShadowTrial). */
  private lampTrial = false;
  /** Unit direction toward the key light; bodies' received-shadow lookups move along it (#266). */
  private readonly bodyShadowToLight = uniform(new THREE.Vector3(0, 0, 1));
  /** Whether drawn bodies are in the set's shadow maps; flags change only when this does (#266). */
  private bodyShadows = false;
  private restoreContentErrors: (() => void) | undefined;
  private readonly contentRoughness = new WeakMap<THREE.Material, number>();
  private readonly started = performance.now();
  private readonly parent: HTMLElement;
  private readonly ready: () => void;
  private readonly unavailable: (reason: "renderer_unavailable" | "assets_unavailable") => void;
  private readonly report: RendererReport;
  private renderer!: THREE.WebGPURenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.OrthographicCamera;
  private canvas: HTMLCanvasElement | undefined;
  private resizeObserver: ResizeObserver | undefined;
  private viewWidth = WIDTH;
  private viewHeight = HEIGHT;
  private outputWidth = WIDTH;
  private outputHeight = HEIGHT;
  private devicePixelRatio = 0;
  private resourceTextureBytes = 0;
  /** One texture per reviewed page, filled only once every listed page has loaded and verified. */
  private atlasTextures: PageTexture[] = [];
  /** Created on the first material animation; undefined when no compressed format is sampled. */
  private materialLoader?: Promise<Awaited<ReturnType<typeof atlasTextureLoader>>>;
  private composer: THREE.RenderPipeline | undefined;
  private scenePass: ReturnType<typeof pass> | undefined;
  private labelPass: LabelPass | undefined;
  private bloom: ReturnType<typeof bloom> | undefined;
  private initialized = false;
  get backend(): "initializing" | "webgpu" | "webgl2" {
    if (!this.initialized) return "initializing";
    return "isWebGPUBackend" in this.renderer.backend ? "webgpu" : "webgl2";
  }
  /** The feed's facts, which patches apply to; `projection` is their look, which is drawn. */
  private facts: SceneProjection | undefined;
  private projection: LookedScene | undefined;
  private scope: string | undefined;
  private atlas = new Map<string, AtlasEntry>();
  private drawn = new Map<ObjectId, Drawn>();
  private surfaceMeshes: THREE.Mesh[] = [];
  private surfaceDecalGroup: THREE.Group | undefined;
  /** #267: close-range decals built in the decal group, drawn only while it is visible. */
  private surfaceDecalsBuilt = 0;
  private surfaceKey = "";
  private order: ObjectId[] = [];
  effects: { role: string; key: string; sprite: Native; index: number }[] = [];
  private effectsKey = "";
  private handlers = new Set<(intent: SceneIntent) => void>();
  private selected: ObjectId | undefined;
  private focused: ObjectId | undefined;
  private hovered: ObjectId | undefined;
  private overlay: Native[] = [];
  private selection:
    | {
        readonly key: string;
        readonly items: readonly { readonly item: Native; readonly dy: number }[];
      }
    | undefined;
  private reducedMotion = false;
  private cycle: PickCycle | undefined;
  private down: { x: number; y: number; cx: number; cy: number; moved: boolean } | undefined;
  private cueKeys: string[] = [];
  private cues: Cue[] = [];
  private motions = new Map<Native, Motion>();
  private focusMotion: Motion | undefined;
  private bounds = {
    x: -WIDTH / (2 * ZOOM.min),
    y: -HEIGHT / (2 * ZOOM.min),
    width: WIDTH / ZOOM.min,
    height: HEIGHT / ZOOM.min,
  };
  private rect: DOMRect | undefined;
  private destroyed = false;
  private assetsFailed = false;
  private dirty = true;
  private frame = 0;
  private previousTime: number | undefined;
  private framesSinceReport = 0;
  private tier: QualityTier = "low";
  private tierKnown = false;
  private readonly tierHandlers = new Set<(tier: QualityTier) => void>();
  /** #356: the device's reported capabilities and the frame-time judge built from them. */
  private device: DeviceProfile | undefined;
  private governor: TierGovernor | undefined;
  private maxDimension = TARGET_FLOOR;
  private renderedLastStep = false;
  private visible = true;
  private rain!: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicNodeMaterial>;
  private night = false;
  /** The pack's day length from the world clock; undefined keeps the canonical day. */
  private dayLength: bigint | undefined;
  private readonly environmentGrade = uniform(new THREE.Color(0xffffff));
  private lights: THREE.PointLight[] = [];
  private sky: THREE.DirectionalLight[] = [];
  private materialPageTextures = new Map<string, PageTexture>();
  private materialTransferBytes = 0;
  /** Compressed pages that failed once; their PNG serves every later use. */
  private failedCompressedPages = new Set<string>();
  private transferHashes = new Set<string>();
  private ambient!: THREE.AmbientLight;
  private ground!: THREE.Mesh<THREE.PlaneGeometry, LitMaterial>;
  private reflections: Native[] = [];
  private effectFades = new Map<Native, { readonly start: number; readonly alpha: number }>();
  private readonly lost = (event: Event) => {
    event.preventDefault();
    if (this.destroyed) return;
    this.report({ name: "client_errors", category: "context_lost", value: 1 });
    this.unavailable("renderer_unavailable");
  };
  private readonly rebound = () => this.refreshBounds();
  private readonly pointerdown = (event: PointerEvent) => {
    this.refreshBounds();
    const [x, y] = this.pointer(event);
    this.down = { x, y, cx: this.camera.position.x, cy: -this.camera.position.y, moved: false };
    this.canvas?.setPointerCapture(event.pointerId);
  };
  private readonly pointermove = (event: PointerEvent) => {
    const [x, y] = this.pointer(event);
    if (this.down) {
      const dx = x - this.down.x,
        dy = y - this.down.y;
      if (this.down.moved || Math.hypot(dx, dy) > DRAG_PX) {
        this.down.moved = true;
        this.focusMotion = undefined;
        this.setCamera({
          x: this.down.cx - dx / this.camera.zoom,
          y: this.down.cy - dy / this.camera.zoom,
          zoom: this.camera.zoom,
        });
      }
      return;
    }
    if (event.pointerType === "touch") return;
    const hovered = this.candidates(x, y, false)[0];
    if (hovered !== this.hovered) {
      this.hovered = hovered;
      this.drawEmphasis();
    }
  };
  private readonly pointerup = (event: PointerEvent) => {
    const down = this.down;
    this.down = undefined;
    if (this.canvas?.hasPointerCapture(event.pointerId))
      this.canvas.releasePointerCapture(event.pointerId);
    if (down?.moved) return;
    const [x, y] = this.pointer(event);
    const touch = event.pointerType === "touch";
    const candidates = this.candidates(x, y, touch);
    if (touch) this.cycle = cyclePick(this.cycle, [x, y], candidates);
    const picked = candidates[touch ? (this.cycle?.index ?? 0) : 0];
    if (picked !== undefined)
      for (const handler of this.handlers) handler({ type: "select", objectId: picked });
  };
  private readonly pointercancel = () => {
    this.down = undefined;
  };
  private readonly pointerleave = () => {
    if (!this.down && this.hovered !== undefined) {
      this.hovered = undefined;
      this.drawEmphasis();
    }
  };
  private readonly wheel = (event: WheelEvent) => {
    event.preventDefault();
    this.setCamera({
      x: this.camera.position.x,
      y: -this.camera.position.y,
      zoom: this.camera.zoom * (event.deltaY > 0 ? 0.9 : 1.1),
    });
  };
  constructor(
    parent: HTMLElement,
    ready: () => void,
    unavailable: (reason: "renderer_unavailable" | "assets_unavailable") => void,
    report: RendererReport = () => {},
    private readonly suppliedContent?: RendererContent,
    private readonly limits: RendererLimits = {},
    private readonly presentations: readonly WorldPresentation[] = worldPresentations,
  ) {
    this.parent = parent;
    this.ready = ready;
    this.unavailable = unavailable;
    this.report = report;
    try {
      const canvas = document.createElement("canvas");
      this.renderer = new THREE.WebGPURenderer({
        canvas,
        antialias: false,
        alpha: false,
        stencil: true,
      });
      this.renderer.onDeviceLost = () => this.lost(new Event("devicelost"));
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(WIDTH, HEIGHT);
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1;
      this.scene = new THREE.Scene();
      this.scene.background = new THREE.Color(0x3f6b3a);
      // Decision: the camera sits CAMERA_DISTANCE from the floor under the view centre, so linear fog
      // 0–90000 keeps the documented subtle 11% veil there on standing quads.
      this.scene.fog = new THREE.Fog(0x43534b, 0, 90000);
      this.camera = new THREE.OrthographicCamera(
        -WIDTH / 2,
        WIDTH / 2,
        HEIGHT / 2,
        -HEIGHT / 2,
        0.1,
        2 * CAMERA_DISTANCE,
      );
      this.camera.position.set(0, 0, floorDepth(0) + CAMERA_DISTANCE);
      this.camera.layers.enable(LABEL_LAYER);
      this.ambient = new THREE.AmbientLight(0xffffff, Math.PI);
      this.scene.add(this.ambient);
      const sky = new THREE.DirectionalLight(0xcbdcff, 0.25 * Math.PI);
      sky.position.set(-200, 400, 500);
      this.scene.add(sky);
      this.sky.push(sky);
      this.ground = new THREE.Mesh(
        new THREE.PlaneGeometry(20000, 40000),
        this.litMaterial({ color: 0x3f6b3a, roughness: 1 }),
      );
      this.ground.rotation.x = -FLOOR_TILT;
      this.scene.add(this.ground);
      this.canvas = canvas;
      parent.appendChild(canvas);
      canvas.style.touchAction = "none";
      canvas.style.display = "block";
      canvas.style.width = "100%";
      this.resizeObserver = new ResizeObserver(() => this.resizeViewport());
      this.resizeObserver.observe(parent);
      this.resizeViewport();
      canvas.addEventListener("webglcontextlost", this.lost);
      canvas.addEventListener("pointerdown", this.pointerdown);
      canvas.addEventListener("pointermove", this.pointermove);
      canvas.addEventListener("pointerup", this.pointerup);
      canvas.addEventListener("pointercancel", this.pointercancel);
      canvas.addEventListener("pointerleave", this.pointerleave);
      canvas.addEventListener("wheel", this.wheel, { passive: false });
      for (const event of REBOUND_EVENTS)
        parent.addEventListener(event, this.rebound, { capture: true });
      globalThis.addEventListener("scroll", this.rebound, { capture: true, passive: true });
      this.refreshBounds();
      void this.initialize();
    } catch {
      queueMicrotask(() => {
        if (!this.destroyed) this.unavailable("renderer_unavailable");
      });
    }
  }
  /** Issue 273: the device's tier, held at or under the caller's ceiling when it gave one. */
  private capped(tier: QualityTier): QualityTier {
    const ceiling = this.limits.tierCeiling;
    return ceiling !== undefined && TIERS.indexOf(ceiling) < TIERS.indexOf(tier) ? ceiling : tier;
  }
  /** Issue 273: the device pixel ratio, held at or under the caller's cap when it gave one. */
  private pixelRatio(): number {
    return Math.min(globalThis.devicePixelRatio || 1, this.limits.maxPixelRatio ?? Infinity);
  }
  private async initialize(): Promise<void> {
    try {
      await this.renderer.init();
      if (this.destroyed) return;
      this.initialized = true;
      this.observeContentErrors();
      this.device = this.readDevice();
      this.maxDimension = this.device.maxDimension;
      this.governor = new TierGovernor(this.capped(tierCeiling(this.device)), FRAME_BUDGET_MS);
      this.setQuality(this.capped(startingTier(this.device)));
      this.frame = requestAnimationFrame(this.step);
      await this.create();
      void this.initializeContent();
    } catch {
      if (!this.destroyed) this.unavailable("renderer_unavailable");
    }
  }
  /** #356: what the started backend reports; `navigator.deviceMemory` only where the browser has it. */
  private readDevice(): DeviceProfile {
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    const memoryGiB = typeof memory === "number" ? { memoryGiB: memory } : {};
    if (this.backend === "webgl2") {
      const gl = this.renderer.getContext() as WebGL2RenderingContext;
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | null;
      return {
        software: softwareIdentity(
          String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? ""),
        ),
        floatTargets: Boolean(gl.getExtension("EXT_color_buffer_float")),
        maxDimension: Math.min(
          Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0,
          Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 0,
          ...(viewport ? [viewport[0] ?? 0, viewport[1] ?? 0] : [0]),
        ),
        ...memoryGiB,
      };
    }
    const device = (this.renderer.backend as { device?: GPUDevice }).device;
    const info = device?.adapterInfo as
      | (GPUAdapterInfo & { isFallbackAdapter?: boolean })
      | undefined;
    return {
      software:
        info?.isFallbackAdapter === true ||
        softwareIdentity(`${info?.architecture ?? ""} ${info?.description ?? ""}`),
      floatTargets: true,
      maxDimension: device?.limits.maxTextureDimension2D ?? 0,
      ...memoryGiB,
    };
  }
  private observeContentErrors(): void {
    if (!this.suppliedContent || this.backend !== "webgpu") return;
    const device = (this.renderer.backend as { device?: GPUDevice }).device;
    if (!device) return;
    const previousPop = device.popErrorScope;
    const previousError = this.renderer.onError;
    const retire = (instance: RendererContentInstance | undefined) => {
      if (instance && !this.destroyed && this.content === instance)
        this.failContent("content_draw");
    };
    // Three r187 consumes its own pipeline validation scopes asynchronously. An outer
    // scope cannot see those errors, and a frame-scoped logger has already been restored.
    const popErrorScope = () => {
      const instance = this.content;
      const result = previousPop.call(device);
      void result
        .then(
          (error) => {
            if (error) retire(instance);
          },
          () => retire(instance),
        )
        .catch(() => {});
      return result;
    };
    device.popErrorScope = popErrorScope;
    const onError: typeof previousError = (info) => {
      retire(this.content);
      previousError.call(this.renderer, info);
    };
    this.renderer.onError = onError;
    this.restoreContentErrors = () => {
      if (device.popErrorScope === popErrorScope) device.popErrorScope = previousPop;
      if (this.renderer.onError === onError) this.renderer.onError = previousError;
    };
  }
  private async initializeContent(): Promise<void> {
    const supplied = this.suppliedContent;
    if (!supplied || this.destroyed) return;
    this.metrics.contentStatus = "loading";
    if (supplied.version !== 1) {
      this.failContent("content_contract");
      return;
    }
    try {
      const instance = await supplied.create(
        Object.freeze({
          THREE: rendererLibrary,
          TSL: rendererNodes,
          backend: this.backend as "webgpu" | "webgl2",
          signal: this.contentAbort.signal,
          qualityTier: this.tier,
          loadModel: (
            gltf: Parameters<typeof loadModel>[0],
            url: string,
            entry: Parameters<typeof loadModel>[2],
            tier: string,
          ) => loadModel(gltf, url, entry, tier, this.contentAbort.signal),
          place: (object: THREE.Object3D, at: { x: number; y: number; elevation?: number }) => {
            const elevation = at.elevation ?? 0;
            object.position.set(
              (at.x + at.y) * PX_PER_METRE,
              (-(at.x - at.y) * PX_PER_METRE) / 2 + elevation * PX_PER_METRE,
              sceneDepth(at.x, at.y, elevation),
            );
            object.scale.set(PX_PER_METRE, PX_PER_METRE, PX_PER_METRE);
          },
          loaders: async (paths: { basis: string; draco: string }) => {
            const loaders = await contentLoaders(this.renderer, paths);
            if (this.contentAbort.signal.aborted) {
              loaders.dispose();
              throw new Error("content retired");
            }
            this.contentLoaderDisposers.add(loaders.dispose);
            return { gltf: loaders.gltf, ktx2: loaders.ktx2 };
          },
        }),
      );
      if (this.contentAbort.signal.aborted) {
        this.disposeInstance(instance);
        return;
      }
      this.content = instance;
      if (
        !instance ||
        !(instance.root instanceof THREE.Group) ||
        instance.root.parent ||
        typeof instance.update !== "function" ||
        !validateContent(instance.root)
      ) {
        this.failContent("content_contract");
        return;
      }
      this.scene.add(instance.root);
      this.metrics.contentStatus = "ready";
      this.setQuality(this.tier);
      this.draw();
      if (this.content === instance)
        this.report({ name: "renderer_content", category: "ready", value: 1 });
    } catch {
      if (!this.destroyed) this.failContent("content_load");
    }
  }
  private disposeInstance(instance: RendererContentInstance): void {
    try {
      instance.dispose?.();
    } catch {
      /* Scene retirement must continue. */
    }
    try {
      if (instance.root instanceof THREE.Group) disposeContent(instance.root, instance.textures);
    } catch {
      /* Invalid content is detached below. */
    }
    instance.root?.removeFromParent();
  }
  private failContent(reason: ContentFailure): void {
    if (this.metrics.contentStatus === "failed") return;
    this.contentAbort.abort();
    const instance = this.content;
    this.content = undefined;
    this.occlusion.reset();
    if (instance) this.disposeInstance(instance);
    this.syncContentLighting();
    for (const dispose of this.contentLoaderDisposers) {
      try {
        dispose();
      } catch {}
    }
    this.contentLoaderDisposers.clear();
    this.metrics.contentStatus = "failed";
    this.metrics.contentFailure = reason;
    this.metrics.contentFailures += 1;
    this.metrics.contentObjects = 0;
    this.report({ name: "renderer_content", category: reason, value: 1 });
    this.draw();
    this.dirty = true;
  }
  private updateContent(timeMs: number): boolean {
    const instance = this.content;
    const projection = this.projection;
    if (!instance || !projection) return false;
    const started = performance.now();
    try {
      instance.update(
        Object.freeze({
          backend: this.backend as "webgpu" | "webgl2",
          qualityTier: this.tier,
          reducedMotion: this.reducedMotion,
          simulationTime: projection.simulationTime,
          weather: Object.freeze({ ...projection.weather }),
          timeMs: this.reducedMotion ? 0 : timeMs,
        }),
      );
      this.applyMaterialTier(true);
      if (!this.content) return true;
      if (instance.root.parent !== this.scene || !validateContent(instance.root)) {
        this.failContent("content_contract");
        return true;
      }
      let count = 0;
      instance.root.traverse(() => {
        count += 1;
      });
      this.metrics.contentObjects = count;
      // Validates lights, contacts and occluders once per update, and fails content_contract.
      this.syncContentLighting();
      this.updateTextureBytes();
      return true;
    } catch {
      this.failContent("content_update");
      return true;
    } finally {
      this.metrics.contentUpdateMs = performance.now() - started;
    }
  }
  private resizeViewport(): void {
    if (!this.renderer || !this.canvas || this.destroyed) return;
    const style = getComputedStyle(this.parent);
    const width = Math.max(
      1,
      this.parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) ||
        WIDTH,
    );
    const height = Math.max(
      1,
      this.parent.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) ||
        HEIGHT,
    );
    const quality = SCENE_QUALITY[this.tier];
    // Three r187 targets: output 12 B/px, scene 12*scale², labels 8, bloom
    // scale²*(8 + 16*(1 + 1/4 + ...)); use the infinite chain as an upper bound.
    const bytesPerPixel = Math.ceil(
      12 +
        12 * quality.renderScale ** 2 +
        (quality.renderScale < 1 ? 8 : 0) +
        quality.bloomScale ** 2 * (8 + (16 * 4) / 3),
    );
    // BloomNode floors five mip levels: its base needs 16 pixels per axis.
    const minSide = quality.bloomScale > 0 ? 16 / quality.bloomScale : 2;
    const pixelBudget = Math.max(
      minSide ** 2,
      Math.min(
        quality.maxOutputPixels,
        Math.floor((quality.textureBytes - this.resourceTextureBytes) / bytesPerPixel),
      ),
    );
    const dpr = this.pixelRatio();
    const scale = Math.min(dpr, Math.sqrt(pixelBudget / (width * height)));
    // Keep the low scene target and every bloom mip at least 1×1.
    // Clamp area and each axis to the 4096 target floor and the device's reported maximum side (#356).
    const maxSide = Math.min(TARGET_FLOOR, this.maxDimension);
    const outputWidth = Math.max(
      minSide,
      Math.min(maxSide, Math.floor(width * scale), Math.floor(pixelBudget / minSide)),
    );
    const outputHeight = Math.max(
      minSide,
      Math.min(maxSide, Math.floor(height * scale), Math.floor(pixelBudget / outputWidth)),
    );
    this.devicePixelRatio = dpr;
    // Contain the original view at every host aspect without distorting isometric proportions.
    const viewWidth = Math.max(WIDTH, (HEIGHT * width) / height);
    const viewHeight = Math.max(HEIGHT, (WIDTH * height) / width);
    if (viewWidth !== this.viewWidth || viewHeight !== this.viewHeight) {
      this.viewWidth = viewWidth;
      this.viewHeight = viewHeight;
      this.camera.left = -viewWidth / 2;
      this.camera.right = viewWidth / 2;
      this.camera.top = viewHeight / 2;
      this.camera.bottom = -viewHeight / 2;
      this.frameCamera(
        [...this.drawn.values()].map(({ visual }) => visual.placement),
        false,
      );
    }
    // Explicit CSS height keeps an auto-height host from growing with its backing buffer.
    this.canvas.style.height = `${height}px`;
    if (outputWidth === this.outputWidth && outputHeight === this.outputHeight) return;
    this.outputWidth = outputWidth;
    this.outputHeight = outputHeight;
    this.renderer.setSize(outputWidth, outputHeight, false);
    this.refreshBounds();
    this.updateTextureBytes();
    this.dirty = true;
  }
  private refreshBounds(): void {
    this.rect = this.canvas?.getBoundingClientRect();
  }
  private pointer(event: PointerEvent): [number, number] {
    const rect = this.rect;
    return rect?.width && rect.height
      ? [
          ((event.clientX - rect.left) * this.viewWidth) / rect.width,
          ((event.clientY - rect.top) * this.viewHeight) / rect.height,
        ]
      : [0, 0];
  }
  private failAssets(): void {
    if (this.destroyed || this.assetsFailed) return;
    this.assetsFailed = true;
    this.report({ name: "asset_cache", category: "failed", value: 1 });
    this.report({ name: "client_errors", category: "asset", value: 1 });
    this.unavailable("assets_unavailable");
  }
  private async fetchAtlas(
    page: string,
    expected: string,
    init?: RequestInit,
    extension: "png" | "ktx2" = "png",
  ): Promise<ArrayBuffer | undefined> {
    try {
      const response = await fetch(`/${page}.${extension}`, init);
      if (!response.ok) return;
      const bytes = await response.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (hash !== expected) return;
      if (!this.transferHashes.has(hash)) {
        this.transferHashes.add(hash);
        this.materialTransferBytes += bytes.byteLength;
      }
      return bytes;
    } catch {
      return;
    }
  }
  /** One page's animations and its digest-verified image; undefined when either is unusable. */
  private async loadPage(page: string): Promise<AtlasPage | undefined> {
    const response = await fetch(`/${page}.animations.json`);
    if (!response.ok) return;
    const source = await response.text();
    this.materialTransferBytes += new TextEncoder().encode(source).byteLength;
    const manifest = JSON.parse(source) as {
      animations: AtlasAnimation[];
      image?: { sha256?: unknown };
    };
    const expected = manifest.image?.sha256;
    if (
      !Array.isArray(manifest.animations) ||
      typeof expected !== "string" ||
      !/^[0-9a-f]{64}$/.test(expected)
    )
      return;
    let bytes = await this.fetchAtlas(page, expected);
    for (let attempt = 0; !bytes && attempt < ATLAS_REFETCHES && !this.destroyed; attempt++) {
      this.report({ name: "asset_cache", category: "failed", value: 1 });
      bytes = await this.fetchAtlas(page, expected, { cache: "reload" });
    }
    if (!bytes || this.destroyed) return;
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    const image = new Image();
    try {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = reject;
        image.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
    return { image, animations: manifest.animations };
  }
  private async materialAnimation(
    animation: AtlasAnimation,
    legacy: AtlasEntry,
  ): Promise<AtlasEntry> {
    if (!animation.material) return legacy;
    this.updateTextureBytes();
    const material = decodeSceneMaterialDelivery(animation.material);
    this.materialLoader ??= atlasTextureLoader(this.renderer).catch(() => {
      // The loader module could not load: every page falls back to its PNG.
      this.materialFallback();
      return undefined;
    });
    const loader = await this.materialLoader;
    if (this.destroyed) throw new Error("renderer retired");
    this.metrics.materialTextureFormat = loader?.format ?? "png";
    const remaining = () => {
      this.updateTextureBytes();
      return {
        transferBytes: Math.max(
          0,
          MATERIAL_DELIVERY_BUDGET.transferBytes - this.materialTransferBytes,
        ),
        textureBytes: Math.max(
          0,
          MATERIAL_DELIVERY_BUDGET.textureBytes - this.metrics.atlasTextureBytes,
        ),
      };
    };
    const rendition = selectMaterialRendition(
      material,
      this.pixelRatio(),
      remaining(),
      ["albedo"],
      loader !== undefined,
    );
    if (!rendition) return legacy;
    const albedo = rendition.channels.albedo;
    const encoding = albedo.encoding ?? "srgb";
    const pages = albedo.pages ?? [
      { atlasId: albedo.frames[0]?.atlasId, image: albedo.image, compressed: albedo.compressed },
    ];
    const textures = new Map<string, PageTexture>();
    for (const page of pages) {
      if (!page.atlasId) throw new Error("material page identity missing");
      const compressedKey = `${page.compressed.sha256}/${encoding}`;
      const pngKey = `${page.image.sha256}/${encoding}`;
      let texture =
        (loader && this.materialPageTextures.get(compressedKey)) ||
        this.materialPageTextures.get(pngKey);
      if (!texture) {
        let key = pngKey;
        if (loader && !this.failedCompressedPages.has(page.compressed.sha256)) {
          // A missing or altered file, a transcoder that fails to load, a worker out of memory or
          // an unexpected size costs this page its compression, not the scene its assets.
          try {
            texture = await this.compressedPage(loader.ktx2, { ...page, atlasId: page.atlasId });
            key = compressedKey;
          } catch (error) {
            if (this.destroyed) throw error;
            this.failedCompressedPages.add(page.compressed.sha256);
            this.materialFallback();
          }
        }
        if (!texture) {
          if (loader) {
            // The rendition was chosen at compressed cost; its PNG must still fit at RGBA8.
            const cost = materialPageCost(page, false);
            const left = remaining();
            if (cost.transferBytes > left.transferBytes || cost.textureBytes > left.textureBytes)
              return legacy;
          }
          texture = await this.pngPage(page.atlasId, page.image.sha256);
          if (
            texture.image.width !== page.image.width ||
            texture.image.height !== page.image.height
          )
            throw new Error("material dimensions differ");
        }
        texture.colorSpace = encoding === "linear" ? THREE.NoColorSpace : THREE.SRGBColorSpace;
        texture.magFilter = THREE.NearestFilter;
        texture.minFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        texture.needsUpdate = true;
        this.atlasTextures.push(texture);
        this.materialPageTextures.set(key, texture);
      }
      textures.set(page.atlasId, texture);
    }
    const frames = albedo.frames.map((frame) => ({
      ...frame,
      texture: textures.get(frame.atlasId ?? pages[0]!.atlasId!),
    }));
    if (!frames.every((frame) => frame.texture)) throw new Error("material frame page missing");
    return { ...animation, density: rendition.density, frames: frames as AtlasEntry["frames"] };
  }
  private materialFallback(): void {
    this.metrics.materialTextureFallbacks += 1;
    this.report({ name: "asset_cache", category: "failed", value: 1 });
  }
  private async pngPage(atlasId: string, sha256: string): Promise<PageTexture> {
    const bytes = await this.fetchAtlas(atlasId, sha256);
    if (!bytes || this.destroyed) throw new Error("material albedo unavailable");
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    const image = new Image();
    try {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = reject;
        image.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
    return new THREE.Texture(image);
  }
  /**
   * A digest-verified KTX2 page, transcoded off the main thread to the device's format, whose
   * dimensions and uploaded size are the ones its budget was charged for.
   */
  private async compressedPage(
    ktx2: NonNullable<Awaited<ReturnType<typeof atlasTextureLoader>>>["ktx2"],
    page: {
      readonly atlasId: string;
      readonly image: { readonly width: number; readonly height: number; readonly bytes: number };
      readonly compressed: { readonly sha256: string; readonly bytes: number };
    },
  ): Promise<PageTexture> {
    const bytes = await this.fetchAtlas(page.atlasId, page.compressed.sha256, undefined, "ktx2");
    if (!bytes || this.destroyed) throw new Error("material albedo unavailable");
    const texture = await new Promise<THREE.CompressedTexture>((resolve, reject) =>
      ktx2.parse(bytes, (texture) => resolve(texture as THREE.CompressedTexture), reject),
    );
    if (
      this.destroyed ||
      texture.mipmaps?.length !== 1 ||
      texture.image.width !== page.image.width ||
      texture.image.height !== page.image.height ||
      THREE.TextureUtils.getByteLength(
        texture.image.width,
        texture.image.height,
        texture.format,
        texture.type,
      ) !== materialPageCost(page, true).textureBytes
    ) {
      texture.dispose();
      throw new Error("material albedo unavailable");
    }
    return texture as unknown as PageTexture;
  }

  private async create(): Promise<void> {
    if (!ATLASES) {
      this.ready();
      this.draw();
      return;
    }
    try {
      const response = await fetch(`/${ATLAS_INDEX}`);
      if (!response.ok) return this.failAssets();
      const indexSource = await response.text();
      this.materialTransferBytes += new TextEncoder().encode(indexSource).byteLength;
      const names = (JSON.parse(indexSource) as { atlases?: unknown }).atlases;
      if (
        !Array.isArray(names) ||
        names.length === 0 ||
        new Set(names).size !== names.length ||
        !names.every((name) => typeof name === "string" && /^[a-z0-9-]+$/.test(name))
      )
        return this.failAssets();
      const pages = await Promise.all(names.map((name: string) => this.loadPage(name)));
      if (this.destroyed) return;
      const keys = pages.flatMap((page) =>
        (page?.animations ?? []).map((a) => `${a.assetId}/${a.animationFamily}`),
      );
      // Every page must load, and each animation appears on exactly one page.
      if (pages.some((page) => !page) || new Set(keys).size !== keys.length)
        return this.failAssets();
      let bytes = 0;
      const textures = new Map<string, PageTexture>();
      (pages as AtlasPage[]).forEach(({ image }, n) => {
        const texture = new THREE.Texture(image);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.magFilter = THREE.NearestFilter;
        texture.minFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        texture.needsUpdate = true;
        this.atlasTextures.push(texture);
        textures.set(names[n] as string, texture);
        bytes += image.width * image.height * 4;
      });
      // A strip that continues onto later pages names each of its frames' pages.
      for (const [n, { animations }] of (pages as AtlasPage[]).entries())
        for (const animation of animations) {
          const frames = animation.frames.map((frame) => ({
            ...frame,
            texture: textures.get(frame.atlasId ?? (names[n] as string)),
          }));
          if (!frames.every((frame) => frame.texture)) return this.failAssets();
          this.atlas.set(
            `${animation.assetId}/${animation.animationFamily}`,
            await this.materialAnimation(animation, {
              ...animation,
              frames: frames as AtlasEntry["frames"],
            }),
          );
        }
      this.updateTextureBytes();
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          JSON.stringify((pages as AtlasPage[]).map((page) => page.animations)),
        ),
      );
      if (this.destroyed) return;
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.report({
        name: "asset_cache",
        category: "loaded",
        value: bytes,
        assetHash: `sha256:${hash}`,
      });
      this.ready();
      this.draw();
    } catch {
      this.failAssets();
    }
  }
  loadSnapshot(snapshot: SceneProjection, kind: "snapshot" | "patch" = "snapshot"): void {
    this.facts = snapshot;
    this.projection = lookScene(snapshot, this.presentations);
    this.draw(kind);
  }
  applyPatch(patch: ScenePatch): void {
    if (!this.facts || patch.fromRevision !== this.facts.revision) return;
    this.loadSnapshot(applyScenePatch(this.facts, patch), "patch");
  }
  onIntent(handler: (intent: SceneIntent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  onOcclusion(handler: (reveal: SceneOcclusionReveal | undefined) => void): () => void {
    return this.occlusion.onReveal(handler);
  }
  setSelection(id?: WorldObjectId): void {
    this.selected = id;
    this.drawEmphasis();
  }
  focus(id?: WorldObjectId): void {
    this.focused = id;
    const drawn = id === undefined ? undefined : this.drawn.get(id);
    if (drawn) {
      const x = drawn.body.position.x,
        y = -drawn.body.position.y;
      if (
        Math.abs(x - this.camera.position.x) > this.viewWidth / (2 * this.camera.zoom) ||
        Math.abs(y + this.camera.position.y) > this.viewHeight / (2 * this.camera.zoom)
      ) {
        if (this.reducedMotion) this.setCamera({ x, y, zoom: this.camera.zoom });
        else
          this.focusMotion = {
            fromX: this.camera.position.x,
            fromY: -this.camera.position.y,
            x,
            y,
            start: performance.now(),
          };
      }
    }
    this.drawEmphasis();
  }
  setDayLength(dayLengthMs: bigint | undefined): void {
    if (dayLengthMs === this.dayLength) return;
    this.dayLength = dayLengthMs;
    this.draw();
  }
  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = enabled;
    if (enabled) {
      for (const [mesh, motion] of this.motions)
        mesh.position.set(motion.x, motion.y, floorDepth(motion.y) + (motion.lift ?? 0));
      this.motions.clear();
      if (this.focusMotion)
        this.setCamera({ x: this.focusMotion.x, y: this.focusMotion.y, zoom: this.camera.zoom });
      this.focusMotion = undefined;
      for (const cue of this.cues) {
        cue.mesh.position.y = cue.y;
        cue.mesh.material.opacity = 1;
      }
    }
    this.animate(0);
    this.updateContent(this.contentTime);
    this.drawEmphasis();
    this.dirty = true;
  }
  /**
   * #266: the quality lab's switch. The decision admits the key lamp's cube map at high only if the
   * lab's frame cost allows; with the trial on, high holds it so that cost can be measured.
   */
  setLampShadowTrial(enabled: boolean): void {
    this.lampTrial = enabled;
    if (!this.renderer) return;
    this.syncContentLighting();
    this.updateTextureBytes();
    this.dirty = true;
  }
  /** Tiers are renderer-local policy; no world or material contract changes when budget drops. */
  setQuality(tier: QualityTier): void {
    if (!(tier in SCENE_QUALITY) || !this.renderer) return;
    this.tier = tier;
    if (this.projection) this.drawSurfaces(this.projection);
    // Shader compilation and target allocation for the new tier are one-time work.
    this.governor?.restart();
    this.syncContentLighting();
    this.updateTextureBytes();
    this.resizeViewport();
    // #266: a tier swaps content materials by copy, so faded ones are restored first; a reveal
    // still due starts again after its dwell.
    this.occlusion.reset();
    this.applyMaterialTier();
    this.disposePost();
    const quality = SCENE_QUALITY[tier];
    this.scenePass = pass(this.scene, this.camera, { stencilBuffer: true });
    // Low tier shades one quarter of the output fragments; logical camera coordinates stay fixed.
    this.scenePass.setResolutionScale(quality.renderScale);
    const color = this.scenePass.getTextureNode("output");
    if (quality.bloomScale > 0) {
      this.bloom = bloom(color, quality.bloomStrength, 0.2, 0.8);
      this.bloom.setResolutionScale(quality.bloomScale);
    }
    let output = this.bloom ? color.add(this.bloom) : color;
    output = vec4(output.rgb.mul(this.environmentGrade), output.a);
    if (quality.renderScale < 1) {
      // Labels skip the reduced scene pass and draw at full resolution, so their text stays legible.
      this.scenePass.setLayers(new THREE.Layers());
      const layer = new THREE.Layers();
      layer.set(LABEL_LAYER);
      this.labelPass = new LabelPass(THREE.PassNode.COLOR, this.scene, this.camera, {
        depthBuffer: false,
      });
      this.labelPass.setLayers(layer);
      // The label target holds colour already weighted by coverage: draw it over the scene.
      const labels = this.labelPass.getTextureNode("output");
      output = vec4(output.rgb.mul(labels.a.oneMinus()).add(labels.rgb), output.a);
    }
    this.composer = new THREE.RenderPipeline(this.renderer, output);
    this.rebuildRain();
    if (this.projection) this.drawEnvironment(this.projection);
    this.rebuildReflections();
    this.updateTextureBytes();
    this.dirty = true;
    this.tierKnown = true;
    for (const handler of [...this.tierHandlers]) handler(tier);
  }
  onQualityTier(handler: (tier: QualityTier) => void): () => void {
    this.tierHandlers.add(handler);
    if (this.tierKnown) handler(this.tier);
    return () => this.tierHandlers.delete(handler);
  }
  private applyMaterialTier(contentOnly = false): void {
    const contentMeshes = new Set<THREE.Object3D>();
    this.content?.root.traverse((object) => contentMeshes.add(object));
    const replacements = new Map<THREE.Material, LitMaterial>();
    let contentFailed = false;
    const root = contentOnly ? this.content?.root : this.scene;
    const tier = this.tier;
    root?.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const owned = contentMeshes.has(object);
      if (!owned && object.userData.source) return;
      const convert = (previous: THREE.Material): THREE.Material => {
        if (
          !(
            previous instanceof THREE.MeshStandardNodeMaterial ||
            previous instanceof THREE.MeshLambertNodeMaterial
          ) ||
          previous instanceof THREE.MeshLambertNodeMaterial === (tier === "low")
        )
          return previous;
        const existing = replacements.get(previous);
        if (existing) return existing;
        const roughness =
          previous instanceof THREE.MeshStandardNodeMaterial
            ? previous.roughness
            : (this.contentRoughness.get(previous) ?? 1);
        const next =
          tier === "low"
            ? new THREE.MeshLambertNodeMaterial().copy(previous)
            : new THREE.MeshStandardNodeMaterial().copy(previous);
        if (owned) this.contentRoughness.set(next, roughness);
        if (next instanceof THREE.MeshStandardNodeMaterial)
          next.roughness = owned ? roughness : object.name === "puddle" ? 0.08 : 1;
        replacements.set(previous, next);
        return next;
      };
      try {
        object.material = Array.isArray(object.material)
          ? object.material.map(convert)
          : convert(object.material);
      } catch (error) {
        if (!owned) throw error;
        contentFailed = true;
      }
    });
    for (const previous of replacements.keys()) {
      try {
        previous.dispose();
      } catch {
        /* Continue retiring shared material resources. */
      }
    }
    if (contentFailed) this.failContent("content_contract");
  }
  private disposePost(): void {
    if (!this.composer) return;
    this.bloom?.dispose();
    this.scenePass?.dispose();
    this.scenePass = undefined;
    this.labelPass?.dispose();
    this.labelPass = undefined;
    this.composer.dispose();
    this.composer = undefined;
    this.bloom = undefined;
  }
  setCamera({ x, y, zoom }: { x: number; y: number; zoom: number }): void {
    if (!this.camera) return;
    zoom = Math.max(ZOOM.min, Math.min(ZOOM.max, zoom));
    const halfX = this.viewWidth / (2 * zoom),
      halfY = this.viewHeight / (2 * zoom);
    x = Math.max(this.bounds.x + halfX, Math.min(this.bounds.x + this.bounds.width - halfX, x));
    y = Math.max(this.bounds.y + halfY, Math.min(this.bounds.y + this.bounds.height - halfY, y));
    this.camera.position.set(x, -y, floorDepth(-y) + CAMERA_DISTANCE);
    this.camera.zoom = zoom;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    if (this.surfaceDecalGroup) {
      this.surfaceDecalGroup.visible = zoom >= CLOSE_RANGE_ZOOM;
      this.metrics.surfaceDecals = this.surfaceDecalGroup.visible ? this.surfaceDecalsBuilt : 0;
    }
    this.syncContentLighting();
    this.dirty = true;
  }
  private frameCamera(placements: readonly ScenePlacement[], reset = true): void {
    const points = placements.map(iso),
      xs = points.map(([x]) => x),
      ys = points.map(([, y]) => y);
    const [minX, maxX, minY, maxY] = points.length
      ? [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
      : [0, 0, 0, 0];
    const cx = ((minX ?? 0) + (maxX ?? 0)) / 2,
      cy = ((minY ?? 0) + (maxY ?? 0)) / 2;
    const width = Math.max(
      (maxX ?? 0) - (minX ?? 0) + 2 * PAN_MARGIN_PX,
      this.viewWidth / ZOOM.min,
    );
    const height = Math.max(
      (maxY ?? 0) - (minY ?? 0) + 2 * PAN_MARGIN_PX,
      this.viewHeight / ZOOM.min,
    );
    this.bounds = { x: cx - width / 2, y: cy - height / 2, width, height };
    this.setCamera(
      reset
        ? { x: cx, y: cy, zoom: 1 }
        : { x: this.camera.position.x, y: -this.camera.position.y, zoom: this.camera.zoom },
    );
  }
  private candidates(x: number, y: number, touch: boolean): ObjectId[] {
    const wx = this.camera.position.x + (x - this.viewWidth / 2) / this.camera.zoom;
    const wy = -this.camera.position.y + (y - this.viewHeight / 2) / this.camera.zoom;
    const radius = (touch ? PICK_PX.touch : PICK_PX.mouse) / this.camera.zoom;
    return this.order.filter((id) => {
      const drawn = this.drawn.get(id);
      if (!drawn) return false;
      return (
        Math.hypot(
          wx - drawn.body.position.x,
          wy + drawn.body.position.y + drawn.visual.height / 2,
        ) <= Math.max(radius, drawn.visual.height / 2)
      );
    });
  }
  private visual(placement: ScenePlacement, key: string | undefined): Visual {
    const label =
      this.projection?.entities.find((entity) => entity.objectId === placement.objectId)
        ?.presentation.label ?? placement.objectId;
    const animation = key === undefined ? undefined : this.atlas.get(key);
    return {
      placement,
      footprint: animation?.footprint ?? { width: 600, depth: 600 },
      anchor: animation?.anchor ?? { x: 8, y: 8 },
      height: animation?.anchor.y ?? 0,
      label,
    };
  }
  // Low tier omits the Standard BRDF's GGX/Fresnel work; both node materials retain projected lights and fog.
  private litMaterial(parameters: {
    color?: number;
    map?: THREE.Texture;
    transparent?: boolean;
    alphaTest?: number;
    depthWrite?: boolean;
    roughness?: number;
  }): LitMaterial {
    const { roughness = 1, ...common } = parameters;
    return this.tier === "low"
      ? new THREE.MeshLambertNodeMaterial(common)
      : new THREE.MeshStandardNodeMaterial({ ...common, roughness });
  }
  private sprite(key: string, name = ""): Native {
    const animation = this.atlas.get(key);
    const frame = animation?.frames[0];
    if (!animation || !frame) {
      // #266: the stand-in's bottom meets the anchor, so the floor in front of it never hides it.
      const standIn = this.ellipse(16, 16, 0xe3ce8b, 1, name);
      standIn.geometry.translate(0, 8, FLOOR_DECAL_LIFT);
      return standIn;
    }
    const material = this.litMaterial({
      map: frame.texture,
      transparent: true,
      alphaTest: 0.05,
      roughness: 1,
      depthWrite: false,
    });
    const density = animation.density ?? 1;
    const logicalWidth = frame.width / density,
      logicalHeight = frame.height / density;
    const geometry = spriteGeometry(logicalWidth, logicalHeight, animation.anchor);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.userData = {
      key,
      frame: -1,
      playing: false,
      width: logicalWidth,
      height: logicalHeight,
      base: new Float32Array(geometry.getAttribute("position").array),
      baseUv: new Float32Array(geometry.getAttribute("uv").array),
    };
    this.setFrame(mesh, 0);
    return mesh;
  }
  private setFrame(mesh: Native, index: number): boolean {
    if (mesh.userData.frame === index) return false;
    const animation = this.atlas.get(mesh.userData.key);
    const frame = animation?.frames[index];
    if (!animation || !frame) return false;
    const uv = mesh.geometry.getAttribute("uv");
    const base = mesh.userData.baseUv as Float32Array | undefined;
    if (!uv || !base) return false;
    if (mesh.material.map !== frame.texture) {
      mesh.material.map = frame.texture;
      mesh.material.needsUpdate = true;
    }
    const image = frame.texture.image;
    // A PNG page uploads flipped (row 0 at v = 1); a KTX2 page uploads top row first at v = 0.
    const flip = frame.texture.flipY;
    for (let i = 0; i < uv.count; i++) {
      const v = (frame.y + frame.height - (base[i * 2 + 1] ?? 0) * frame.height) / image.height;
      uv.setXY(i, (frame.x + (base[i * 2] ?? 0) * frame.width) / image.width, flip ? 1 - v : v);
    }
    uv.needsUpdate = true;
    mesh.userData.frame = index;
    return true;
  }
  private spawn(
    visual: Visual,
    x: number,
    y: number,
    depth: number,
    key: string | undefined,
  ): Drawn {
    const span = ((visual.footprint.width + visual.footprint.depth) / 1000) * PX_PER_METRE;
    const shadow = this.contact(span);
    const body = key
      ? this.sprite(key, String(visual.placement.objectId))
      : new THREE.Mesh(
          // #266: the circle's bottom meets the anchor, so the floor in front of it never hides it.
          new THREE.CircleGeometry(8, 32).translate(0, 8, FLOOR_DECAL_LIFT),
          this.litMaterial({ color: 0xe3ce8b, roughness: 1 }),
        );
    body.position.set(x, -y, depth);
    // #266: the contact lies on the surface the body stands on, at its real (elevated) depth.
    shadow.position.set(x, -y, depth + FLOOR_DECAL_LIFT);
    // #266: one picture. A body joins the set's shadow maps, cast by its silhouette from either side.
    if (body.material instanceof THREE.NodeMaterial && body.material.lights) {
      body.material.shadowSide = THREE.DoubleSide;
      const lift =
        Math.max(visual.footprint.depth / 2000, BODY_SHADOW_MIN_LIFT_METRES) * PX_PER_METRE;
      body.material.receivedShadowPositionNode = positionWorld.add(
        this.bodyShadowToLight.mul(lift),
      );
      // The key lamp's map lifts toward the lamp instead (LampShadowNode).
      body.material.userData.shadowLift = lift;
    }
    body.castShadow = body.receiveShadow = this.bodyShadows;
    this.scene.add(body, shadow);
    return { visual, body, shadow, key };
  }
  /**
   * #266: the contact shape, `span` units across, lying on the floor. It uses the scene's lit
   * material in black, so fog, tone mapping, grade and depth treat it as they treat the set.
   */
  private contact(span: number): Native {
    const material = this.litMaterial({
      color: 0x000000,
      transparent: true,
      depthWrite: false,
      roughness: 1,
    });
    material.opacityNode = CONTACT_OPACITY;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(span, span), material);
    mesh.name = "contact";
    mesh.rotation.x = -FLOOR_TILT;
    mesh.frustumCulled = false;
    mesh.userData.span = span;
    return mesh;
  }
  private draw(kind: "snapshot" | "patch" = "snapshot"): void {
    const projection = this.projection;
    if (
      !this.initialized ||
      (ATLASES && this.atlasTextures.length === 0) ||
      !projection ||
      this.destroyed
    )
      return;
    const started = performance.now();
    const scope = `${projection.tenantId}/${projection.worldId}/${projection.timelineId}/${projection.spaceId}`;
    const placements = pickOrder(projection);
    const bindings = new Map(
      projection.presentationBindings.map((binding) => [binding.objectId, binding]),
    );
    const rebuilt = scope !== this.scope;
    if (rebuilt) {
      for (const drawn of this.drawn.values()) this.release(drawn);
      this.drawn.clear();
      this.releaseEffects();
      this.releaseSurfaces();
      this.scope = scope;
      this.frameCamera(placements);
    }
    const present = new Set(placements.map((at) => at.objectId));
    for (const [id, drawn] of this.drawn)
      if (!present.has(id)) {
        this.release(drawn);
        this.drawn.delete(id);
      }
    [...placements].reverse().forEach((placement, index) => {
      const binding = bindings.get(placement.objectId);
      const bound = binding && `${binding.assetId}/${binding.animationFamily}`;
      const key = bound && this.atlas.has(bound) ? bound : undefined;
      const visual = this.visual(placement, key),
        [x, y] = iso(placement),
        depth = sceneDepth(placement.x, placement.y, placement.elevation);
      let drawn = this.drawn.get(placement.objectId);
      if (drawn && drawn.key !== key) {
        this.release(drawn);
        drawn = undefined;
      }
      if (!drawn) {
        drawn = this.spawn(visual, x, y, depth, key);
        this.drawn.set(placement.objectId, drawn);
      } else {
        const move = movement(drawn.visual.placement, placement);
        for (const mesh of [drawn.body, drawn.shadow]) {
          const motion = this.motions.get(mesh);
          const lift = depth - floorDepth(-y) + (mesh === drawn.body ? 0 : FLOOR_DECAL_LIFT);
          if (
            move === "snap" ||
            this.reducedMotion ||
            (mesh.position.x === x && mesh.position.y === -y)
          ) {
            this.motions.delete(mesh);
            mesh.position.set(x, -y, floorDepth(-y) + lift);
          } else if (motion?.x !== x || motion.y !== -y || motion.lift !== lift) {
            this.motions.set(mesh, {
              fromX: mesh.position.x,
              fromY: mesh.position.y,
              x,
              y: -y,
              start: performance.now(),
              lift,
            });
          }
        }
        drawn.visual = visual;
      }
      drawn.body.userData.wind = binding?.sway === true;
      drawn.body.renderOrder = 10000 + index;
      if (!this.motions.has(drawn.body)) drawn.body.position.z = depth;
      drawn.body.material.depthWrite = this.content ? true : !drawn.key;
      // #266: a body hides the selected character's silhouette where it stands in front of it.
      clearsSilhouette(drawn.body.material);
      drawn.shadow.renderOrder = index;
    });
    this.order = placements.map((at) => at.objectId);
    this.drawEffects(projection);
    this.drawSurfaces(projection);
    this.drawEnvironment(projection);
    this.drawEmphasis();
    this.rebuildReflections();
    this.metrics.entityCount = this.drawn.size;
    this.metrics.contactShadows = this.drawn.size + this.contentContacts.length;
    this.updateTextureBytes();
    this.dirty = true;
    if (!rebuilt)
      this.metrics.patchMs = Math.max(this.metrics.patchMs, performance.now() - started);
    this.report({ name: "scene_apply_ms", category: kind, value: performance.now() - started });
  }
  private release(drawn: Drawn): void {
    this.motions.delete(drawn.body);
    this.motions.delete(drawn.shadow);
    this.remove(drawn.body);
    this.remove(drawn.shadow);
  }
  private remove(mesh: Native): void {
    const standIn = mesh.userData.standIn as Native | undefined;
    if (standIn) {
      standIn.removeFromParent();
      standIn.geometry.dispose();
      standIn.material.dispose();
    }
    mesh.removeFromParent();
    mesh.geometry?.dispose();
    if (
      mesh.material?.map &&
      !this.atlasTextures.includes(mesh.material.map as PageTexture) &&
      mesh.userData.ownsTexture !== false
    )
      mesh.material.map.dispose();
    mesh.material?.dispose();
  }
  private drawEnvironment(projection: LookedScene): void {
    this.night = isNight(projection.simulationTime, this.dayLength);
    this.scene.userData.night = this.night;
    const environment = projection.lighting?.environment;
    this.environmentGrade.value.set(environment?.gradeColour ?? 0xffffff);
    this.ambient.intensity = environment?.ambientIntensity ?? Math.PI * (this.night ? 0.4 : 1);
    this.ambient.color.set(environment?.ambientColour ?? (this.night ? 0x9caeca : 0xffffff));
    if (this.scene.background instanceof THREE.Color)
      this.scene.background.set(
        environment?.backgroundColour ?? (this.night ? 0x192b20 : 0x3f6b3a),
      );
    if (this.scene.fog instanceof THREE.Fog)
      this.scene.fog.color.set(environment?.fogColour ?? (this.night ? 0x25334c : 0x43534b));
    if (this.ground.material instanceof THREE.MeshStandardNodeMaterial)
      this.ground.material.roughness = projection.weather.rainIntensity > 0 ? 0.45 : 1;
    this.rain.visible = projection.weather.rainIntensity > 0;
    if (projection.lighting) {
      projection.lighting.directional.forEach((source, index) => {
        let light = this.sky[index];
        if (!light) {
          light = new THREE.DirectionalLight();
          this.sky.push(light);
          this.scene.add(light);
        }
        light.color.set(source.colour);
        light.intensity = source.intensity;
        light.position.set(...(source.direction.map((v) => -v) as [number, number, number]));
        light.userData.shadowDirection = light.position.clone().normalize();
      });
      while (this.sky.length > projection.lighting.directional.length)
        this.retireSky(this.sky.pop()!);
      this.scene.userData.gradingKey = projection.lighting.gradingKey;
      this.scene.userData.weatherIntensity = projection.lighting.weatherIntensity;
    } else {
      while (this.sky.length > 1) this.retireSky(this.sky.pop()!);
      if (!this.sky[0]) {
        const sky = new THREE.DirectionalLight();
        this.sky.push(sky);
        this.scene.add(sky);
      }
      const sky = this.sky[0];
      if (sky) {
        sky.color.set(0xcbdcff);
        sky.intensity = 0.25 * Math.PI;
        sky.position.set(-200, 400, 500);
        sky.userData.shadowDirection = sky.position.clone().normalize();
      }
      delete this.scene.userData.gradingKey;
      delete this.scene.userData.weatherIntensity;
    }
    let lightCount = 0;
    const frames = new Map(projection.frames.map((frame) => [frame.frameId, frame]));
    const sources =
      projection.lighting?.placed ??
      shownEffects(projection, this.dayLength).flatMap((effect) =>
        effect.role === "puddle"
          ? []
          : [{ pose: effect.pose, colour: "#ffb966", intensity: 1500, rangeMetres: 14.4 }],
      );
    for (const effect of sources) {
      if (effect.intensity === 0) continue;
      const at = poseMetres(frames, effect.pose);
      if (!at) continue;
      const [x, y] = iso(at);
      // Decision: 1500 candela at a 35 px offset warms nearby quads; 180 px bounds each source.
      let light = this.lights[lightCount++];
      if (!light) {
        light = new THREE.PointLight(0xffb966, 1500, 180, 2);
        this.lights.push(light);
        this.scene.add(light);
      }
      light.color.set(effect.colour);
      light.intensity = effect.intensity;
      light.distance = effect.rangeMetres * PX_PER_METRE;
      // #266: the offset is from the source's real depth, so the light stays 35 units in front of it.
      light.position.set(x, -y + 12, sceneDepth(at.x, at.y, at.elevation) + 35);
    }
    while (this.lights.length > lightCount) this.lights.pop()?.removeFromParent();
    this.syncContentLighting();
  }
  private retireSky(light: THREE.DirectionalLight): void {
    light.dispose();
    light.shadow.dispose();
    light.shadow.map = null;
    light.shadow.mapPass = null;
    light.removeFromParent();
    light.target.removeFromParent();
  }
  private syncContentLighting(): void {
    if (!this.renderer || !this.scene) return;
    if (this.content && !validateContentLighting(this.content)) {
      this.failContent("content_contract");
      return;
    }
    const quality = SCENE_QUALITY[this.tier];
    const sources = this.content?.lights ?? [];
    const count = Math.min(sources.length, quality.contentLights);
    for (let index = 0; index < count; index++) {
      const source = sources[index]!;
      let light = this.contentLights[index];
      if (!light) {
        light = new THREE.PointLight();
        this.contentLights.push(light);
        this.scene.add(light);
      }
      light.color.set(source.colour);
      light.intensity = source.intensity;
      light.distance = source.rangeMetres * PX_PER_METRE;
      light.position.set(
        ...(source.position.map((value) => value * PX_PER_METRE) as [number, number, number]),
      );
    }
    while (this.contentLights.length > count) {
      const light = this.contentLights.pop()!;
      this.retireLamp(light);
      light.removeFromParent();
      light.dispose();
    }
    this.metrics.contentLights = count;
    const shadows = this.content?.shadows === true;
    const maps = shadows ? Math.min(this.sky.length, quality.shadowMaps) : 0;
    let key: THREE.PointLight | undefined;
    for (const light of this.contentLights)
      if (light.intensity > (key?.intensity ?? 0)) key = light;
    this.keyLamp = key;
    const lampMap = shadows && this.lampMaps(this.tier) > 0 && key !== undefined;
    this.renderer.shadowMap.enabled = maps > 0 || lampMap;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.ground.receiveShadow = maps > 0 || lampMap;
    for (const light of this.contentLights) {
      if (!lampMap || light !== key) {
        this.retireLamp(light);
        continue;
      }
      if (!light.castShadow) light.shadow.shadowNode = new LampShadowNode(light, light.shadow);
      light.castShadow = true;
      light.shadow.mapSize.set(quality.lampShadowMapSize, quality.lampShadowMapSize);
      light.shadow.camera.near = 1;
      light.shadow.camera.far = light.distance;
      light.shadow.camera.updateProjectionMatrix();
      // The sky's bias; a point light's depth is normalised by its range, which it holds against acne.
      light.shadow.bias = -0.0001;
    }
    let keyIntensity = -1;
    this.sky.forEach((original, index) => {
      const enabled = index < maps;
      let light = original;
      // Three r187 retains depth bindings across a target resize; a new light retires that cache (#184).
      if (enabled && original.castShadow && original.shadow.mapSize.x !== quality.shadowMapSize) {
        light = new THREE.DirectionalLight(original.color, original.intensity);
        light.position.copy(original.position);
        light.userData.shadowDirection = original.userData.shadowDirection;
        this.retireSky(original);
        this.sky[index] = light;
        this.scene.add(light);
      }
      const retiringShadow = !enabled && light.castShadow;
      if (retiringShadow) {
        light.dispose();
        light.shadow.dispose();
        light.shadow.map = null;
        light.shadow.mapPass = null;
      }
      light.castShadow = enabled;
      if (!enabled) {
        if (retiringShadow && light.userData.shadowDirection)
          light.position.copy(light.userData.shadowDirection);
        light.target.position.set(0, 0, 0);
        light.target.updateMatrixWorld();
        return;
      }
      light.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
      const direction = light.userData.shadowDirection ?? light.position.clone().normalize();
      light.target.position.set(
        this.camera.position.x,
        this.camera.position.y,
        floorDepth(this.camera.position.y),
      );
      light.target.updateMatrixWorld();
      const camera = light.shadow.camera;
      // #184: diagonal radius covers the view for every light direction; 128px includes nearby casters.
      const extent =
        Math.hypot(
          (this.camera.right - this.camera.left) / this.camera.zoom / 2,
          ((this.camera.top - this.camera.bottom) / this.camera.zoom / 2) * 2,
        ) + 128;
      const distance = Math.max(1000, extent + 128);
      light.position.copy(light.target.position).addScaledVector(direction, distance);
      camera.left = camera.bottom = -extent;
      camera.right = camera.top = extent;
      camera.near = 0.1;
      camera.far = distance + extent + 128;
      camera.updateProjectionMatrix();
      light.shadow.bias = -0.0001;
      // The brightest shadow-casting light is the key; bodies lift toward it.
      if (light.intensity > keyIntensity) {
        keyIntensity = light.intensity;
        this.bodyShadowToLight.value.copy(direction).normalize();
      }
    });
    this.metrics.shadowMaps = maps;
    this.metrics.lampShadowMaps = lampMap ? 1 : 0;
    const casting = maps > 0 || lampMap;
    if (this.bodyShadows !== casting) {
      this.bodyShadows = casting;
      for (const drawn of this.drawn.values())
        drawn.body.castShadow = drawn.body.receiveShadow = this.bodyShadows;
    }
    this.syncContentContacts();
    this.updateStandIns();
    // Three r187 ShadowNode: reserve 12 B/px conservatively for RGBA, depth and backend overhead.
    this.metrics.shadowTextureBytes =
      maps * quality.shadowMapSize ** 2 * 12 +
      (lampMap ? lampMapBytes(quality.lampShadowMapSize) : 0);
  }
  private retireLamp(light: THREE.PointLight): void {
    if (!light.castShadow) return;
    light.castShadow = false;
    light.dispose();
    light.shadow.dispose();
    light.shadow.map = null;
    light.shadow.mapPass = null;
    Reflect.deleteProperty(light.shadow, "shadowNode");
  }
  /**
   * #266: the lamp maps a tier holds: its budget, or, while the quality lab's trial is on, one at a
   * tier that sizes a lamp map (high), so its frame cost can be measured before the budget admits it.
   */
  private lampMaps(tier: QualityTier): number {
    const quality = SCENE_QUALITY[tier];
    return Math.max(
      quality.lampShadowMaps,
      this.lampTrial && quality.lampShadowMapSize > 0 ? 1 : 0,
    );
  }
  /**
   * #266: where no lamp map is held, each contact shape carries a streak away from the key lamp.
   * It is a child of the contact, so it moves with it and hides with it. Placed every frame from
   * the contact's current position; scratch-free. Returns whether anything on screen changed.
   */
  private updateStandIns(): boolean {
    const lamp = this.metrics.lampShadowMaps > 0 ? undefined : this.keyLamp;
    // Without a lamp to place them for, nothing moves until a showing stand-in must hide.
    if (!lamp && this.metrics.lampStandIns === 0) return false;
    let changed = false,
      shown = 0;
    for (const drawn of this.drawn.values()) {
      const state = this.placeStandIn(drawn.shadow, lamp);
      shown += state & 1;
      changed ||= state > 1;
    }
    for (const contact of this.contentContacts) {
      const state = this.placeStandIn(contact, lamp);
      shown += state & 1;
      changed ||= state > 1;
    }
    this.metrics.lampStandIns = shown;
    return changed;
  }
  /** Returns bit 0: the stand-in shows; bit 1: its look changed. */
  private placeStandIn(contact: Native, lamp: THREE.PointLight | undefined): number {
    let decal = contact.userData.standIn as Native | undefined;
    const span = contact.userData.span as number;
    const ox = (lamp?.position.x ?? 0) - contact.position.x,
      oy = (lamp?.position.y ?? 0) - contact.position.y,
      oz = (lamp?.position.z ?? 0) - contact.position.z;
    const distance = Math.hypot(ox, oy, oz),
      range = lamp?.distance ?? 0;
    const strength =
      lamp && contact.visible && distance < range
        ? STAND_IN.strength * (1 - distance / range) ** 2
        : 0;
    if (strength <= 0) {
      if (!decal?.visible) return 0;
      decal.visible = false;
      return 2;
    }
    if (!decal) {
      const uniformStrength = uniform(0);
      const material = this.litMaterial({
        color: 0x000000,
        transparent: true,
        depthWrite: false,
        roughness: 1,
      });
      material.opacityNode = uniformStrength.mul(STAND_IN_SHAPE);
      decal = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
      decal.name = "lamp-shadow";
      decal.frustumCulled = false;
      decal.visible = false;
      decal.userData.strength = uniformStrength;
      contact.userData.standIn = decal;
      contact.add(decal);
    }
    // The lamp's floor point lies along the floor normal; local x/y of a floor vector are its true
    // lengths (world dy counts twice, the plane being tilted 60 degrees).
    const height = Math.max(oy * FLOOR_NORMAL_Y + oz * FLOOR_NORMAL_Z, 1e-3);
    const awayX = -ox,
      awayY = 2 * (-oy + height * FLOOR_NORMAL_Y);
    const run = Math.hypot(awayX, awayY);
    const angle = Math.atan2(awayY, awayX);
    const length =
      span *
      (STAND_IN.minLength + (STAND_IN.maxLength - STAND_IN.minLength) * (run / (run + height)));
    const shape = decal.userData;
    const changed =
      !decal.visible ||
      Math.abs(shape.strength.value - strength) > 1e-3 ||
      Math.abs(decal.rotation.z - angle) > 1e-3 ||
      Math.abs(decal.scale.x - length) > 1e-3;
    if (changed) {
      shape.strength.value = strength;
      decal.rotation.z = angle;
      decal.scale.set(length, span * STAND_IN.width, 1);
      decal.position.set((Math.cos(angle) * length) / 2, (Math.sin(angle) * length) / 2, 0);
      decal.visible = true;
    }
    decal.renderOrder = contact.renderOrder;
    return changed ? 3 : 1;
  }
  /**
   * #266: content's contact descriptors draw the projected bodies' contact shape, on every tier.
   * Runs with every content update; a contact is rebuilt or moved only when its descriptor changes.
   */
  private syncContentContacts(): void {
    const contacts = this.content?.contacts ?? NO_CONTACTS;
    while (this.contentContacts.length > contacts.length) this.remove(this.contentContacts.pop()!);
    for (let index = 0; index < contacts.length; index++) {
      const at = contacts[index]!;
      const span = (at.widthMetres + at.depthMetres) * PX_PER_METRE;
      let mesh = this.contentContacts[index];
      if (mesh?.userData.span !== span) {
        if (mesh) this.remove(mesh);
        mesh = this.contact(span);
        mesh.renderOrder = 0;
        this.contentContacts[index] = mesh;
        this.scene.add(mesh);
      }
      const placed = mesh!.userData,
        elevation = at.elevation ?? 0;
      if (placed.x === at.x && placed.y === at.y && placed.elevation === elevation) continue;
      placed.x = at.x;
      placed.y = at.y;
      placed.elevation = elevation;
      // The scene's iso() mapping, inline; the shape lies at the point's real (elevated) depth.
      mesh!.position.set(
        (at.x + at.y) * PX_PER_METRE,
        -(at.x - at.y) * (PX_PER_METRE / 2) + elevation * PX_PER_METRE,
        sceneDepth(at.x, at.y, elevation) + FLOOR_DECAL_LIFT,
      );
    }
    this.metrics.contactShadows = this.drawn.size + this.contentContacts.length;
  }
  private releaseSurfaces(): void {
    for (const mesh of this.surfaceMeshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.surfaceMeshes = [];
    this.surfaceDecalGroup?.removeFromParent();
    this.surfaceDecalGroup = undefined;
    this.surfaceKey = "";
    this.surfaceDecalsBuilt = 0;
    this.metrics.surfaceZones = this.metrics.surfaceDecals = this.metrics.surfaceDecalsWithheld = 0;
  }
  /**
   * #267: the derived look of the projected surfaces, lying on the floor. A region is a quad over its
   * rectangle, an object a floor ellipse at its foot; decals show only at close range.
   */
  private drawSurfaces(projection: LookedScene): void {
    if (!projection.surfaces) {
      if (this.surfaceKey) this.releaseSurfaces();
      return;
    }
    const look = surfaceLook(
      projection.surfaces,
      this.tier,
      `${projection.worldId}/${projection.timelineId}`,
    );
    const frames = new Map(projection.frames.map((frame) => [String(frame.frameId), frame]));
    // Each zone's floor shape in scene units: a polygon (region) or an ellipse (object foot).
    const shapes = look.zones.map(({ host }) => {
      if (host.kind === "object") {
        const drawn = this.drawn.get(host.objectId);
        if (!drawn) return undefined;
        const [x, y] = iso(drawn.visual.placement),
          span = Number(drawn.shadow.userData.span);
        return {
          x,
          y,
          z: sceneDepth(
            drawn.visual.placement.x,
            drawn.visual.placement.y,
            drawn.visual.placement.elevation,
          ),
          span,
        };
      }
      const frame = frames.get(host.frameId),
        metres = frame && metresPerUnit(frame.unit.name);
      if (!frame || frame.version !== host.frameVersion || metres === undefined) return undefined;
      const [x0 = 0, y0 = 0] = framePosition(frame, host.min).map((v) => v * metres),
        [x1 = 0, y1 = 0] = framePosition(frame, host.max).map((v) => v * metres);
      return {
        corners: [x0, y0, x1, y1],
        span: Math.min(Math.abs(x1 - x0), Math.abs(y1 - y0)) * PX_PER_METRE,
      };
    });
    const key = JSON.stringify([look, shapes], (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    if (key === this.surfaceKey) return;
    this.releaseSurfaces();
    this.surfaceKey = key;
    const group = new THREE.Group();
    this.surfaceDecalGroup = group;
    group.visible = (this.camera?.zoom ?? 1) >= CLOSE_RANGE_ZOOM;
    const add = (
      parent: THREE.Object3D,
      geometry: THREE.BufferGeometry,
      tint: string,
      opacity: number,
      order: number,
    ) => {
      const material = this.litMaterial({
        color: new THREE.Color(tint).getHex(),
        transparent: true,
        depthWrite: false,
        roughness: 1,
      });
      material.opacity = opacity;
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = order;
      parent.add(mesh);
      this.surfaceMeshes.push(mesh);
      return mesh;
    };
    let zones = 0,
      decals = 0;
    look.zones.forEach((zone, index) => {
      const shape = shapes[index];
      if (!shape) return;
      zones++;
      decals += zone.decals.length;
      const at = (u: number, v: number): [number, number, number] => {
        if (!shape.corners) {
          const [px, py, pz] = objectSurfacePoint(
            { x: shape.x, y: shape.y, z: shape.z, span: shape.span },
            u,
            v,
          );
          return [px, py, pz + FLOOR_DECAL_LIFT];
        }
        const [x0, y0, x1, y1] = shape.corners as [number, number, number, number];
        const [sx, sy] = iso({ x: x0 + (x1 - x0) * u, y: y0 + (y1 - y0) * v, elevation: 0 });
        return [sx, -sy, floorDepth(-sy) + FLOOR_DECAL_LIFT];
      };
      for (const layer of zone.layers) {
        let geometry: THREE.BufferGeometry;
        if (shape.corners) {
          const quad = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)];
          geometry = new THREE.BufferGeometry()
            .setAttribute("position", new THREE.Float32BufferAttribute(quad.flat(), 3))
            .setAttribute(
              "normal",
              new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
            )
            .setIndex([0, 1, 2, 0, 2, 3]);
        } else geometry = new THREE.CircleGeometry(shape.span / 2, 32);
        const mesh = add(this.scene, geometry, layer.tint, layer.opacity, -2);
        if (!shape.corners) {
          mesh.position.set(...at(0.5, 0.5));
          mesh.rotation.x = -FLOOR_TILT;
        }
      }
      for (const decal of zone.decals) {
        const length = decal.length * shape.span;
        const mesh = add(
          group,
          new THREE.PlaneGeometry(length, length / 6),
          decal.tint,
          decal.opacity,
          -1,
        );
        mesh.position.set(...at(decal.u, decal.v));
        mesh.rotation.set(-FLOOR_TILT, 0, decal.angle, "XYZ");
      }
    });
    this.scene.add(group);
    this.metrics.surfaceZones = zones;
    this.surfaceDecalsBuilt = decals;
    this.metrics.surfaceDecals = group.visible ? decals : 0;
    this.metrics.surfaceDecalsWithheld = look.withheld;
    this.dirty = true;
  }
  private drawEffects(projection: LookedScene): void {
    const effects = projection.effects ?? [];
    const key = JSON.stringify(
      effects.map((effect) => [effect.role, effect.assetId, effect.animationFamily, effect.pose]),
    );
    if (key !== this.effectsKey) {
      this.releaseEffects();
      this.effectsKey = key;
      const frames = new Map(projection.frames.map((frame) => [frame.frameId, frame]));
      effects.forEach((effect, index) => {
        const key = `${effect.assetId}/${effect.animationFamily}`,
          at = poseMetres(frames, effect.pose);
        if (!this.atlas.has(key) || !at) return;
        const [x, y] = iso(at),
          sprite = this.sprite(key, effect.role);
        sprite.position.set(
          x,
          -y,
          effect.role === "puddle"
            ? floorDepth(-y) + FLOOR_DECAL_LIFT
            : sceneDepth(at.x, at.y, at.elevation ?? 0),
        );
        sprite.renderOrder = effect.role === "puddle" ? 5000 + index : 20000 + index;
        sprite.visible = false;
        if (effect.role !== "puddle") {
          (sprite.material as LitMaterial).emissive.set(0xffb966);
          (sprite.material as LitMaterial).emissiveIntensity = EMISSIVE_LUMINANCE.max;
        } else {
          if (sprite.material instanceof THREE.MeshStandardNodeMaterial)
            sprite.material.roughness = 0.08;
          sprite.material.stencilWrite = true;
          sprite.material.stencilRef = 1;
          sprite.material.stencilFunc = THREE.AlwaysStencilFunc;
          sprite.material.stencilZPass = THREE.ReplaceStencilOp;
        }
        this.scene.add(sprite);
        this.effects.push({ role: effect.role, key, sprite, index });
      });
    }
    const shown = new Set(shownEffects(projection, this.dayLength));
    for (const item of this.effects) {
      const daylight = projection.lighting?.environment?.daylight;
      const alpha = item.role !== "puddle" && daylight !== undefined ? 1 - daylight : 1;
      const visible =
        item.role !== "puddle" && daylight !== undefined
          ? alpha > 0
          : shown.has(effects[item.index] as NonNullable<LookedScene["effects"]>[number]);
      const was = item.sprite.visible && !this.effectFades.has(item.sprite);
      if (visible) {
        this.effectFades.delete(item.sprite);
        item.sprite.visible = true;
        item.sprite.material.opacity = alpha;
      } else if (was && item.role === "puddle" && !this.reducedMotion)
        this.effectFades.set(item.sprite, {
          start: performance.now(),
          alpha: item.sprite.material.opacity,
        });
      else if (!this.effectFades.has(item.sprite)) item.sprite.visible = false;
      item.sprite.userData.playing =
        visible && !this.reducedMotion && (this.atlas.get(item.key)?.frames.length ?? 0) > 1;
    }
    this.metrics.effectCount = this.effects.length;
  }
  private releaseEffects(): void {
    for (const { sprite } of this.effects) this.remove(sprite);
    this.effects = [];
    this.effectsKey = "";
    this.effectFades.clear();
    this.metrics.effectCount = 0;
  }
  private rebuildRain(): void {
    if (this.rain) this.remove(this.rain);
    const count = SCENE_QUALITY[this.tier].rain;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 6), 3));
    const material = new THREE.LineBasicNodeMaterial({
      color: 0xa5bed7,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: false,
    });
    this.rain = new THREE.LineSegments(geometry, material);
    this.rain.name = "rain";
    this.rain.renderOrder = 30000;
    this.rain.frustumCulled = false;
    this.rain.visible = (this.projection?.weather.rainIntensity ?? 0) > 0;
    this.scene.add(this.rain);
  }
  private rebuildReflections(): void {
    for (const mirror of this.reflections) this.remove(mirror);
    this.reflections = [];
    if (
      !SCENE_QUALITY[this.tier].reflections ||
      !this.projection ||
      !shownEffects(this.projection, this.dayLength).some((effect) => effect.role === "puddle")
    )
      return;
    for (const drawn of this.drawn.values()) {
      const mirror = new THREE.Mesh(drawn.body.geometry.clone(), drawn.body.material.clone());
      // The mirrored image (scale.y -0.5) lies on the floor in front of the body, as its sprite's
      // below-anchor pixels do, so the tilted floor never hides it.
      const vertices = mirror.geometry.getAttribute("position");
      for (let i = 0; i < vertices.count; i++)
        vertices.setZ(i, Math.max(0, vertices.getY(i)) * 0.5 * Math.sqrt(3));
      mirror.userData.ownsTexture = false;
      mirror.material.transparent = true;
      mirror.material.opacity = 0.22;
      mirror.material.depthWrite = false;
      mirror.material.stencilWrite = true;
      mirror.material.stencilRef = 1;
      mirror.material.stencilFunc = THREE.EqualStencilFunc;
      // Bit 1 only: the occlusion silhouette owns bit 2 (#266).
      mirror.material.stencilFuncMask = 1;
      mirror.material.stencilFail = THREE.KeepStencilOp;
      mirror.material.stencilZFail = THREE.KeepStencilOp;
      mirror.material.stencilZPass = THREE.KeepStencilOp;
      mirror.scale.y = -0.5;
      mirror.renderOrder = 9000;
      mirror.userData.source = drawn.body;
      mirror.position.copy(drawn.body.position);
      mirror.position.z = drawn.body.position.z + FLOOR_DECAL_LIFT;
      this.scene.add(mirror);
      this.reflections.push(mirror);
    }
  }
  private ellipse(
    width: number,
    height: number,
    color: number,
    alpha: number,
    name: string,
    stroke = 0,
    fillAlpha = alpha,
  ): Native {
    const pad = stroke + 2,
      scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil((width + 2 * pad) * scale);
    canvas.height = Math.ceil((height + 2 * pad) * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas labels unavailable");
    ctx.scale(scale, scale);
    ctx.beginPath();
    ctx.ellipse(width / 2 + pad, height / 2 + pad, width / 2, height / 2, 0, 0, Math.PI * 2);
    const hex = `#${color.toString(16).padStart(6, "0")}`;
    if (fillAlpha > 0) {
      ctx.globalAlpha = fillAlpha;
      ctx.fillStyle = hex;
      ctx.fill();
    }
    if (stroke > 0) {
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = hex;
      ctx.lineWidth = stroke;
      ctx.stroke();
    }
    const mesh = this.canvasMesh(canvas, width + 2 * pad, height + 2 * pad, name);
    mesh.userData = {
      width,
      height,
      lineWidth: stroke,
      fillColor: color,
      fillAlpha,
      strokeAlpha: alpha,
    };
    return mesh;
  }
  private canvasMesh(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    name: string,
  ): Native {
    const texture = new THREE.CanvasTexture(canvas);
    texture.generateMipmaps = false;
    texture.minFilter = THREE.LinearFilter;
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicNodeMaterial({
        map: texture,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        toneMapped: false,
        fog: false,
      }),
    );
    mesh.name = name;
    mesh.renderOrder = 40000;
    mesh.frustumCulled = false;
    return mesh;
  }
  private label(text: string, pill: boolean, panelOnly = false): Native {
    const canvas = document.createElement("canvas"),
      ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas labels unavailable");
    ctx.font = "13px sans-serif";
    const textWidth = Math.ceil(ctx.measureText(text).width),
      textHeight = 16;
    const width = textWidth + (pill ? 20 : 0),
      height = textHeight + (pill ? 8 : 0);
    canvas.width = width * 2;
    canvas.height = height * 2;
    ctx.scale(2, 2);
    ctx.font = "13px sans-serif";
    if (pill) {
      ctx.beginPath();
      ctx.roundRect(0.5, 0.5, width - 1, height - 1, height / 2);
      ctx.fillStyle = "rgb(30 33 22 / 92%)";
      ctx.fill();
      ctx.strokeStyle = "rgb(168 195 148 / 60%)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (!panelOnly) {
      ctx.fillStyle = TEXT;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, width / 2, height / 2);
    }
    const mesh = this.canvasMesh(canvas, width, height, pill ? "selection-pill" : "hover-label");
    mesh.layers.set(LABEL_LAYER);
    mesh.userData = {
      width,
      height,
      ...(panelOnly ? {} : { text }),
      textWidth,
      textHeight,
      fillColor: PANEL,
      fillAlpha: 0.92,
      lineWidth: 1,
      strokeAlpha: 0.6,
      radius: height / 2,
      isRounded: pill,
    };
    return mesh;
  }
  private drawEmphasis(): void {
    if (!this.scene) return;
    for (const mesh of this.overlay) this.remove(mesh);
    this.overlay = [];
    const feet = (id: ObjectId | undefined) => (id === undefined ? undefined : this.drawn.get(id));
    for (const [id, name, width, color] of [
      [this.hovered, "hover-affordance", 24, 0xffffff],
      [this.focused, "focus-affordance", 40, 0x9fd3ff],
    ] as const) {
      const drawn = feet(id);
      if (!drawn) continue;
      const mesh = this.ellipse(width, width / 2, color, 1, name, 1, 0);
      mesh.position.copy(drawn.body.position);
      mesh.position.z += 30;
      this.scene.add(mesh);
      this.overlay.push(mesh);
    }
    const selected = feet(this.selected);
    const key = selected
      ? `${this.selected}\u0000${selected.visual.label}\u0000${selected.visual.height}`
      : "";
    if (key !== this.selection?.key) {
      for (const { item } of this.selection?.items ?? []) this.remove(item);
      this.selection = undefined;
    }
    if (selected) {
      if (!this.selection) {
        const items = [
          { item: this.ellipse(48, 24, SAGE, 0.15, "selection-glow", 10, 0), dy: 0 },
          { item: this.ellipse(40, 20, SAGE, 0.35, "selection-glow", 6, 0), dy: 0 },
          { item: this.ellipse(32, 16, SAGE, 1, "selection-ring", 3, 0.18), dy: 0 },
        ];
        const pill = this.label(selected.visual.label, true, true);
        const label = this.label(selected.visual.label, false);
        label.name = "selection-label";
        pill.renderOrder = 40001;
        label.renderOrder = 40002;
        const dy = -selected.visual.height - 6 - pill.userData.height / 2;
        items.push({ item: pill, dy }, { item: label, dy });
        this.selection = { key, items };
        for (const { item } of items) this.scene.add(item);
      }
      this.moveSelection(selected);
    }
    const hovered = this.hovered !== this.selected ? feet(this.hovered) : undefined;
    if (hovered) {
      const mesh = this.label(hovered.visual.label, false);
      mesh.position.set(
        hovered.body.position.x + 12 + mesh.userData.width / 2,
        hovered.body.position.y + hovered.visual.height + 10 - mesh.userData.height / 2,
        hovered.body.position.z + 30,
      );
      this.scene.add(mesh);
      this.overlay.push(mesh);
    }
    this.updateTextureBytes();
    this.dirty = true;
  }
  private moveSelection(selected: Drawn): void {
    for (const { item, dy } of this.selection?.items ?? [])
      item.position.set(
        selected.body.position.x,
        selected.body.position.y - dy,
        selected.body.position.z + 30,
      );
  }
  emitCue(cue: SceneTransientCue): void {
    const drawn = this.drawn.get(cue.objectId);
    if (!drawn || !this.scene)
      return void this.report({ name: "dropped_cues", category: "unknown_entity", value: 1 });
    if (this.cueKeys.includes(cue.dedupeKey))
      return void this.report({ name: "dropped_cues", category: "duplicate", value: 1 });
    const remaining = Date.parse(cue.expiresAt) - Date.now();
    if (!(remaining > 0))
      return void this.report({ name: "dropped_cues", category: "expired", value: 1 });
    this.cueKeys.push(cue.dedupeKey);
    if (this.cueKeys.length > CUE_KEYS) this.cueKeys.shift();
    const mesh = this.ellipse(8, 8, 0xffe9a8, 1, "cue");
    mesh.position.set(
      drawn.body.position.x,
      drawn.body.position.y + drawn.visual.height,
      drawn.body.position.z + 40,
    );
    const now = performance.now();
    this.cues.push({
      mesh,
      start: now,
      end: now + Math.min(remaining, CUE_MS),
      y: mesh.position.y,
    });
    this.scene.add(mesh);
    this.updateTextureBytes();
    this.dirty = true;
  }
  private animate(time: number): boolean {
    let changed = false;
    const t = this.reducedMotion ? 0 : time;
    for (const drawn of this.drawn.values()) {
      if (!drawn.key) continue;
      const animation = this.atlas.get(drawn.key);
      const count = animation?.frames.length ?? 1;
      const index = Math.floor(t / (animation?.durationMs ?? 250)) % count;
      drawn.body.userData.playing = !this.reducedMotion && count > 1;
      changed = this.setFrame(drawn.body, index) || changed;
      // The pack's binding declares what sways; absent #66 wind maps use a gentle uniform weight.
      const wind = SCENE_QUALITY[this.tier].wind && drawn.body.userData.wind;
      if (!wind && drawn.body.userData.base && drawn.body.userData.swayed) {
        drawn.body.geometry.getAttribute("position").array.set(drawn.body.userData.base);
        drawn.body.geometry.getAttribute("position").needsUpdate = true;
        drawn.body.userData.swayed = false;
        changed = true;
      }
      if (wind) {
        const position = drawn.body.geometry.getAttribute("position"),
          base = drawn.body.userData.base;
        if (base) {
          for (let i = 0; i < position.count; i++) {
            const y = base[i * 3 + 1] ?? 0;
            position.array[i * 3] =
              (base[i * 3] ?? 0) + Math.sin(t / 450 + y / 12) * Math.max(0, y) * 0.025;
          }
          position.needsUpdate = true;
          drawn.body.userData.swayed = true;
          changed = !this.reducedMotion || changed;
        }
      }
    }
    for (const { key, sprite } of this.effects) {
      if (!sprite.visible) continue;
      const animation = this.atlas.get(key);
      const count = animation?.frames.length ?? 1;
      sprite.userData.playing = !this.reducedMotion && !this.effectFades.has(sprite) && count > 1;
      changed =
        this.setFrame(
          sprite,
          sprite.userData.playing ? Math.floor(t / (animation?.durationMs ?? 250)) % count : 0,
        ) || changed;
    }
    if (this.rain?.visible && SCENE_QUALITY[this.tier].rain > 0) {
      const array = this.rain.geometry.getAttribute("position").array as Float32Array;
      const width = this.viewWidth / this.camera.zoom,
        height = this.viewHeight / this.camera.zoom;
      for (let i = 0; i < array.length / 6; i++) {
        const x = this.camera.position.x + (((i * 73.17) % width) - width / 2);
        const y = this.camera.position.y + height / 2 - ((i * 41.71 + t * 0.2) % height);
        array.set([x, y, floorDepth(y) + 50, x - 2, y + 9, floorDepth(y + 9) + 50], i * 6);
      }
      this.rain.geometry.getAttribute("position").needsUpdate = true;
      changed = !this.reducedMotion || changed;
    }
    changed = this.updateStandIns() || changed;
    for (const mirror of this.reflections) {
      const source = mirror.userData.source;
      mirror.position.set(
        source.position.x,
        source.position.y,
        source.position.z + FLOOR_DECAL_LIFT,
      );
      if (mirror.userData.frame !== source.userData.frame) {
        const uv = mirror.geometry.getAttribute("uv");
        uv.array.set(source.geometry.getAttribute("uv").array);
        uv.needsUpdate = true;
        // A frame on a continuation page swaps the source's map; the mirror borrows the same page.
        if (mirror.material.map !== source.material.map) {
          mirror.material.map = source.material.map;
          mirror.material.needsUpdate = true;
        }
        mirror.userData.frame = source.userData.frame;
        changed = true;
      }
    }
    return changed;
  }
  private renderFrame(): void {
    const previous = THREE.getConsoleFunction();
    let contentError = false;
    if (this.content)
      THREE.setConsoleFunction((level, message, ...parameters) => {
        if (level === "error") contentError = true;
        if (previous) previous(level, message, ...parameters);
        else console[level](message, ...parameters);
      });
    try {
      if (this.composer) this.composer.render();
      else this.renderer.render(this.scene, this.camera);
      // Three r187 reports some shader-building exceptions through its logger rather than throwing.
      if (contentError) throw new Error("content render failed");
    } finally {
      THREE.setConsoleFunction(previous);
    }
  }
  private readonly step = (frameTime: number) => {
    if (this.destroyed) return;
    this.frame = requestAnimationFrame(this.step);
    if (this.devicePixelRatio !== this.pixelRatio()) this.resizeViewport();
    if (!this.initialized || (ATLASES && this.atlasTextures.length === 0) || !this.projection)
      return;
    const delta = this.previousTime === undefined ? 0 : frameTime - this.previousTime;
    this.previousTime = frameTime;
    if (delta > 0) {
      this.metrics.frameMs.push(delta);
      if (this.metrics.frameMs.length > FRAME_SAMPLES) this.metrics.frameMs.shift();
      if (++this.framesSinceReport >= FRAME_SAMPLES) {
        this.framesSinceReport = 0;
        const sorted = [...this.metrics.frameMs].sort((a, b) => a - b),
          p95 = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
        this.report({ name: "frame_ms", category: "p95", value: p95 });
      }
    }
    this.judgeFrame(delta);
    // rAF timestamps precede callback execution; GPU work can delay them past a motion's start.
    const time = performance.now();
    let changed = this.dirty;
    for (const [mesh, motion] of this.motions) {
      const progress = Math.min(1, (time - motion.start) / INTERPOLATION_MS);
      mesh.position.x = motion.fromX + (motion.x - motion.fromX) * progress;
      mesh.position.y = motion.fromY + (motion.y - motion.fromY) * progress;
      mesh.position.z = floorDepth(mesh.position.y) + (motion.lift ?? 0);
      if (progress >= 1) this.motions.delete(mesh);
      changed = true;
    }
    if (this.focusMotion) {
      const motion = this.focusMotion,
        progress = Math.min(1, (time - motion.start) / INTERPOLATION_MS);
      this.setCamera({
        x: motion.fromX + (motion.x - motion.fromX) * progress,
        y: motion.fromY + (motion.y - motion.fromY) * progress,
        zoom: this.camera.zoom,
      });
      if (progress >= 1) this.focusMotion = undefined;
      changed = true;
    }
    for (const [sprite, fade] of this.effectFades) {
      const progress = this.reducedMotion ? 1 : Math.min(1, (time - fade.start) / INTERPOLATION_MS);
      sprite.material.opacity = fade.alpha * (1 - progress);
      if (progress >= 1) {
        sprite.visible = false;
        this.effectFades.delete(sprite);
      }
      changed = true;
    }
    for (const cue of this.cues) {
      if (time >= cue.end) {
        this.remove(cue.mesh);
        changed = true;
      } else if (!this.reducedMotion) {
        const progress = (time - cue.start) / (cue.end - cue.start);
        cue.mesh.position.y = cue.y + progress * 12;
        cue.mesh.material.opacity = 1 - progress;
        changed = true;
      }
    }
    const cueCount = this.cues.length;
    this.cues = this.cues.filter((cue) => time < cue.end);
    if (cueCount !== this.cues.length) this.updateTextureBytes();
    this.contentTime = time;
    // Issue 273: a still renderer updates its content only on a frame it already draws, since world
    // content reports a change on every update.
    if (!this.limits.stillFrames || changed) changed = this.updateContent(time) || changed;
    changed = this.animate(time) || changed;
    const selected = this.selected === undefined ? undefined : this.drawn.get(this.selected);
    if (selected) this.moveSelection(selected);
    // #266: only the selected body is tested against content's occluders, and only with content.
    if (this.content)
      changed =
        this.occlusion.update({
          scene: this.scene,
          objectId: this.selected,
          body: selected?.body,
          camera: this.camera,
          occluders: this.content.occluders ?? [],
          reducedMotion: this.reducedMotion,
          now: time,
        }) || changed;
    if (changed) {
      try {
        this.renderFrame();
      } catch {
        if (!this.content) {
          this.unavailable("renderer_unavailable");
          return;
        }
        this.failContent("content_draw");
        try {
          this.renderFrame();
        } catch {
          this.unavailable("renderer_unavailable");
          return;
        }
      }
      this.dirty = false;
      this.metrics.firstRenderMs ??= performance.now() - this.started;
    }
    this.renderedLastStep = changed;
  };
  /**
   * #356: judge only intervals that span a rendered frame while the page is visible and no content
   * is loading, restarting after a hidden spell; change tier only to one loaded content fits.
   */
  private judgeFrame(delta: number): void {
    const visible = document.visibilityState === "visible";
    if (visible && !this.visible) this.governor?.restart();
    this.visible = visible;
    if (!visible || !this.renderedLastStep || delta <= 0 || !this.governor) return;
    // Content sizes its resources for the tier it loads under: hold judging until it is ready,
    // which restarts the governor, so no step down can retire it before it becomes ready.
    if (this.metrics.contentStatus === "loading") return;
    const next = this.governor.sample(delta, this.tier, (tier) => this.contentFits(tier));
    if (next) this.setQuality(next);
  }
  /** Whether loaded content's resources fit a tier's texture ceiling, as updateTextureBytes judges. */
  private contentFits(tier: QualityTier): boolean {
    if (!this.content) return true;
    const quality = SCENE_QUALITY[tier];
    const resources =
      this.resourceTextureBytes -
      this.metrics.shadowTextureBytes +
      quality.shadowMaps * quality.shadowMapSize ** 2 * 12 +
      this.lampMaps(tier) * lampMapBytes(quality.lampShadowMapSize);
    return resources + MIN_TARGET_BYTES <= quality.textureBytes;
  }
  private updateTextureBytes(): void {
    // WebGPURenderer allocates by Texture identity on both backends, not by shared image source.
    const textures = new Set<THREE.Texture>();
    for (const texture of this.atlasTextures) textures.add(texture);
    for (const texture of this.content?.textures ?? []) textures.add(texture);
    this.scene?.traverse((object) => {
      if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return;
      const material = object.material;
      for (const surface of Array.isArray(material) ? material : [material])
        for (const texture of materialTextures(surface)) textures.add(texture);
      if (object instanceof THREE.SkinnedMesh && object.skeleton.boneTexture)
        textures.add(object.skeleton.boneTexture);
    });
    let bytes = 0;
    let atlasBytes = 0;
    const pages = new Set<THREE.Texture>(this.atlasTextures);
    for (const texture of textures) {
      const image = texture.image as { width: number; height: number } | undefined;
      let size = 0;
      if (texture instanceof THREE.CompressedTexture)
        size = texture.mipmaps.reduce((total, mip) => total + mip.data.byteLength, 0);
      else if (image) {
        const data = (image as { data?: ArrayBufferView }).data;
        size =
          (data?.byteLength ?? image.width * image.height * 4) *
          (texture.generateMipmaps ? 4 / 3 : 1);
      }
      if (pages.has(texture)) atlasBytes += size;
      else bytes += size;
    }
    bytes += this.metrics.shadowTextureBytes;
    this.metrics.atlasTextureBytes = atlasBytes;
    const changed = this.resourceTextureBytes !== bytes;
    this.resourceTextureBytes = bytes;
    if (this.content && bytes + MIN_TARGET_BYTES > SCENE_QUALITY[this.tier].textureBytes) {
      this.failContent("content_contract");
      return;
    }
    if (changed) this.resizeViewport();
    // Three r187 Renderer output conversion retains RGBA16F + depth/stencil storage.
    // Conservatively include it even when RenderPipeline handles output conversion itself.
    bytes += this.outputWidth * this.outputHeight * 12;
    const quality = SCENE_QUALITY[this.tier];
    bytes +=
      Math.floor(this.outputWidth * quality.renderScale) *
      Math.floor(this.outputHeight * quality.renderScale) *
      12;
    // A reduced tier's full-resolution label pass: one RGBA16F target without depth.
    if (this.labelPass) bytes += this.outputWidth * this.outputHeight * 8;
    const scale = quality.bloomScale;
    if (scale > 0) {
      // BloomNode has a bright target and two five-level RGBA16F chains, starting at bloomScale.
      let width = Math.floor(this.outputWidth * scale),
        height = Math.floor(this.outputHeight * scale);
      bytes += width * height * 8;
      for (let level = 0; level < 5; level++) {
        bytes += width * height * 16;
        width = Math.floor(width / 2);
        height = Math.floor(height / 2);
      }
    }
    this.metrics.textureBytes = bytes;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.tierHandlers.clear();
    this.resizeObserver?.disconnect();
    this.restoreContentErrors?.();
    this.restoreContentErrors = undefined;
    this.contentAbort.abort();
    this.occlusion.dispose();
    this.releaseSurfaces();
    if (this.content) this.disposeInstance(this.content);
    this.content = undefined;
    this.syncContentLighting();
    for (const light of this.sky) this.retireSky(light);
    for (const dispose of this.contentLoaderDisposers) {
      try {
        dispose();
      } catch {}
    }
    this.contentLoaderDisposers.clear();
    cancelAnimationFrame(this.frame);
    this.canvas?.removeEventListener("webglcontextlost", this.lost);
    this.canvas?.removeEventListener("pointerdown", this.pointerdown);
    this.canvas?.removeEventListener("pointermove", this.pointermove);
    this.canvas?.removeEventListener("pointerup", this.pointerup);
    this.canvas?.removeEventListener("pointercancel", this.pointercancel);
    this.canvas?.removeEventListener("pointerleave", this.pointerleave);
    this.canvas?.removeEventListener("wheel", this.wheel);
    for (const event of REBOUND_EVENTS)
      this.parent.removeEventListener(event, this.rebound, { capture: true });
    globalThis.removeEventListener("scroll", this.rebound, { capture: true });
    this.disposePost();
    if (this.scene)
      for (const mesh of [...this.scene.children]) {
        if (mesh instanceof THREE.Mesh || mesh instanceof THREE.LineSegments)
          this.remove(mesh as Native);
        else this.scene.remove(mesh);
      }
    for (const texture of this.atlasTextures) texture.dispose();
    this.atlasTextures = [];
    void this.materialLoader?.then((loader) => loader?.release()).catch(() => {});
    this.canvas?.remove();
    // Three r187 dispose awaits init, which rejects again when both backends are unavailable.
    void this.renderer?.dispose().catch(() => {});
    this.handlers.clear();
    this.drawn.clear();
    this.atlas.clear();
    this.effects = [];
    this.overlay = [];
    this.selection = undefined;
    this.facts = undefined;
    this.projection = undefined;
    this.order = [];
    this.cueKeys = [];
    this.cues = [];
    this.motions.clear();
    this.effectFades.clear();
    this.lights = [];
    this.contentContacts = [];
    this.reflections = [];
    this.metrics.textureBytes = 0;
    this.metrics.atlasTextureBytes = 0;
  }
}
