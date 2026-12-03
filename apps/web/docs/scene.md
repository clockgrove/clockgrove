# Lit isometric scene

This is the contract for the world shell Three.js WebGPURenderer canvas (`src/renderer.ts`) and its bridge
(`src/world-scene-adapter.ts`). The renderer choice is recorded in the accepted [renderer ADR](../../../docs/adr/clockgrove-adr-renderer-bake-off.md);
the scene contract is [Wave 4 plan §9](../../../docs/waves/clockgrove-wave-4-visual-projection-web-client-implementation-plan.md#9-scene-implementation).

## Adapter

`WorldSceneAdapter` implements the §9.1 interface and is the only React/renderer bridge. The bridge
imports only `@clockgrove/contracts` (`tools/web-boundaries.mjs`).

- `loadSnapshot(projection)` draws a committed `SceneProjection`. The shell calls it with each
  projection the convergence reducer commits, and never with anything else (plan §8). Entities that
  persist across loads keep their sprites, so they move instead of respawning. A change of scope
  rebuilds the scene and reframes the camera.
- `applyPatch(patch)` applies only the next contiguous patch, through the same `applyScenePatch` the
  reducer uses. A stale, duplicate or gapped patch changes nothing, because recovery belongs to the
  reducer.
- `emitCue(cue)` draws a short marker once per dedupe key until the cue expires. It remembers at most
  64 keys and forgets the oldest first. A cue never changes the projection. The socket does not yet
  forward cues to the shell.
- `setSelection(id?)` and `focus(id?)` draw the selection and keyboard-focus emphasis. `focus` also
  pans the camera when its entity is out of view. With no id, `focus` clears the focus affordance.
  Both the optional id and the pan widen §9.1, which declares `focus(id: WorldObjectId)` only: every
  adapter, the headless 3D fixture included, must accept `focus(undefined)` as clearing focus.
- `setDayLength(dayLengthMs?)` takes the installed pack's day length from the world clock the HUD
  shows (`WorldClock.dayLengthMs`); undefined while the clock is unread or when the pack declares
  none, which keeps the canonical 86 400 000 ms day. Night follows it (below).
- `setReducedMotion(enabled)` follows `prefers-reduced-motion`. While it is on, moves snap,
  animations hold frame 0, rain does not animate, focus pans are immediate and cues do not drift.
- `onIntent(handler)` receives `{ type: "select", objectId }` intents. Intents only select. The
  canvas never mutates the world.
- `destroy()` removes canvas/context listeners, cancels the animation frame, clears intent handlers,
  and disposes scene geometries, materials, textures, postprocessing targets and renderer resources.
- The adapter refreshes the canvas bounds when a pointer enters or presses the canvas, or the page
  or any element around the canvas scrolls. Pointer moves do not trigger repeated layout reads.

When the world shell sets `scene.atlases`, the renderer reads the reviewed output's `atlases.json`
index and loads every page it lists, so a logical atlas split into `-page-N` pages and a world with
several atlas ids both draw all their assets. For each page it loads the page's animation manifest,
then fetches the page image itself and compares the SHA-256 of its bytes with the manifest's
`image.sha256` before any use. A copy is refused when the fetch fails, the response is not ok or the
hash differs. A refused copy is discarded, reported as `asset_cache` `failed`, and fetched once more
with `cache: "reload"`. A second refusal fails the whole load. A missing or malformed index, a page
that does not load, or an animation listed on two pages reports `asset_cache` `failed` and
`client_errors` `asset`, and the renderer is unavailable. Only once every page is verified and loaded
(each through a blob URL, revoked once loaded) are their animations merged into one map, keyed
`assetId/animationFamily`, and reported ready as one `asset_cache` `loaded`, which advances boot to
`critical_assets_ready`. The renderer also reports when it becomes unavailable, with a
reason: a missing, unverifiable or unloadable reviewed atlas is `assets_unavailable` and a lost
WebGL context is `renderer_unavailable`. A presentation the client refuses, such as a decal budget
that cannot hold the labelled zones' marks, is `presentation_refused`, and the arrival status names
the refused field and why. The shell then destroys the adapter and shows the text path. The reducer's committed projection is untouched.

## Material delivery

A material-enabled atlas animation exposes every named channel and supplied density. Both 1× and
2× are present, with optional 4×. Each channel identifies a content-addressed PNG fallback and a
KTX2 texture (Basis Universal UASTC, `ktx2-uastc`), dimensions, byte sizes and frame rectangles.
The renderer loads one of the two per page, chosen per device when the first material animation
loads:

- It asks the initialized backend, WebGPU features or WebGL2 extensions, through Three's
  `KTX2Loader.detectSupport`. When the device samples ASTC 4×4, BC7, ETC2 RGBA8 or BC3, in that
  order of preference, it fetches the page's `.ktx2`, verifies its SHA-256 and transcodes it off
  the main thread to that format. Desktop GPUs, which typically sample only BC formats, get BC7
  (BC3 without BPTC); phones get ASTC, or ETC2 without it.
- Only a device that samples none of them fetches the `.png` page and uploads RGBA8.
  `metrics.materialTextureFormat` reports `astc`, `bc7`, `etc2`, `bc3` or `png`.
- A compressed page that fails, whether its `.ktx2` is missing or fails its hash, the transcoder
  does not load, the worker runs out of memory or the transcoded size is not the charged one,
  falls back to that page's hash-verified PNG. The PNG is charged at RGBA8 against what remains
  of the budgets; if it no longer fits, the animation draws its flat sprite. Other pages and flat
  sprites are unaffected. Each fallback adds one to `metrics.materialTextureFallbacks` and
  reports `asset_cache` `failed`; a page that failed is not retried. Only a failed PNG page fails
  the scene's assets, as before.

The renderer keeps one KTX2 loader, shared by material pages and world content
(`loaders()`), so the transcoder and its workers load once per renderer; it is disposed when the
renderer and every content loader holding it have released it. The Basis transcoder
(`basis_transcoder.js` and `.wasm`) comes from the pinned `three` installation as built assets of
this app, served from its own origin, and is fetched only when the first KTX2 texture parses
(see [third-party notices](../../../THIRD_PARTY_NOTICES.md)). A transcoded page keeps its file's top-row-first orientation (`flipY` false),
so the sprite's texture coordinates follow each texture's `flipY`.

Selection considers device pixel ratio and what remains of the asset transfer and atlas page
texture budgets, measured as this device loads the pages (`materialPageCost`): a compressed page
costs its KTX2 bytes to fetch and 16 bytes per 4×4 block to upload, the size of every format UASTC
transcodes to; a PNG page costs its PNG bytes and RGBA8. `atlasTextureBytes` counts the bytes each
page actually uploaded, so a phone or desktop page costs a quarter of its PNG fallback. A smaller
rendition preserves the same logical frame size, anchor and world footprint. The renderer honours
the albedo's declared colour encoding on either path; channels it cannot shade remain available
through the shared adapter data and do not prevent drawing albedo. The existing text fallback and
reduced-motion policy apply to material-enabled assets too.

`apps/web/test/material-delivery.journey.contract.test.ts` proves rendition and channel selection
within the delivery budgets. No browser test proves which compressed format a device class
uploads.

Real phones remain a maintainer step: on a recent Android phone (Chrome) and iPhone (Safari),
open a world with material assets, confirm `metrics.materialTextureFormat` is `astc` (or `etc2`),
the network panel shows `.ktx2` pages and no material `.png`, and the sprites draw the right way
up.

The feed carries facts, and the web client derives the look (`apps/web/src/scene-look.ts`,
`lookScene`): from the feed's `pack`, `routes`, `movements`, `activities`, entities, clock and
weather and the world's
presentation records, which Vite compiles in from `CLOCKGROVE_WORLD_PRESENTATION` (a world's
`runtime.json`; the fixture's when unset; see
[browser shell v1](../../../docs/protocols/world-presentation.md#browser-shell-v1), read with
`@clockgrove/assets/presentation`, which refuses a malformed record naming the field), it derives
each projected object's binding (an actor's activity family when its asset draws it: `moving` while
its movement is active, `shelter` for `seek-shelter`, `arrived` at its action's target, `seeking`
short of it; otherwise the pack's default), the bound family's `material`, the sound `audio` cues
(below), the placed `effects` and the `lighting`: sun/moon directions and colours,
placed light properties, weather intensity and a grading key. `ThreeWorldSceneAdapter` applies
patches to the facts and draws their look. A world whose record has no materials is unlit and
keeps the existing environment policy.

## Isometric rules (§9.2)

- **Camera.** The camera is fixed at 2:1 isometric, with east running down-right and north running
  up-right. The scale is 12.5 px per metre, which is the issue 813 golden's 80 mm per pixel, so reviewed
  sprites draw 1:1. Frame units become metres by unit name through `SPATIAL_UNITS` in `@clockgrove/contracts` (metre, meter, centimetre,
  centimeter, millimetre, millimeter); decoding refuses any other unit name. On each scope's first snapshot the camera is centred on the projected entities. Panning
  (by drag) is bounded to 160 px beyond them, and never less than the view at the smallest zoom. Zoom
  (by wheel) is clamped to `scene.camera.minZoom`–`maxZoom` from the browser shell presentation.
  Omitted camera input retains 0.75–2. Limits must be finite, positive and include initial zoom 1;
  the pan bounds include the view at the configured minimum zoom. There is no rotation.
  For a deep-zoom composition, `{ "minZoom": 0.1, "maxZoom": 24 }` spans an overview and a
  close-up: a 0.5 m vertical content mesh occupies 150 of the 400 logical view pixels at 24×
  (0.5 × 12.5 × 24), exceeding issue #184’s one-third-height target at 640×400.
  The fixture allows up to 96×: its 390×844 portrait view has logical height about 1385,
  requiring about 74× for that same half-metre subject to occupy one third of the viewport. Zoom changes the
  orthographic projection continuously; geometry stays at its native rendering resolution.
- **Real depth (#266).** The 2:1 mapping is read as a 30° camera pitch, so the scene has real
  world-space depth: a metre of `x − y` toward the viewer is 6.25 px down the screen and
  6.25√3 scene units nearer the camera, and a metre of elevation is 12.5 px up and 12.5/√3 nearer
  (`sceneDepth` in `renderer-content.ts`). The floor is a real plane through the origin with normal
  (0, sin 60°, cos 60°): at elevation 0 its depth is −√3 times the scene Y. The ground mesh lies on
  it; the orthographic camera stays 10,000 units from the floor under the view centre (near 0.1, far
  20,000), so screen positions, picking and pan are unchanged and only depth is real. Linear fog
  from 0 to 90,000 keeps the 11% veil at the view centre and varies a few percent with depth across
  the view. Every projected body's anchor sits at its real depth on every path. A sprite's quad keeps
  every pixel row and gains a row at its anchor; the rows below the anchor lie on the floor, so the
  floor never clips them. A body without a sprite (the fallback circle or ellipse) stands with its
  bottom at the anchor. Contact shapes, puddles and puddle reflections lie on the floor. Sprites and
  these decals sit 0.5 units toward the camera off the floor, about 400 steps of a 24-bit depth
  buffer over the 20,000-unit range but only 46 mm of world depth, so they never share the ground's
  depth. A projected lamp's point light sits 12 units up the screen from the lamp and 35 units in
  front of its real depth. Labels, selection, cues and rain draw without depth testing.
  Contact shapes, shadow maps and later ambient occlusion can therefore read real distances.
- **Visual entity.** Each drawn entity has explicit geometry:
  - **Footprint** in millimetres, drawn as the body's contact shape (see Grounding and one picture).
  - **Anchor**, the frame pixel that stands on the pose.
  - **Elevation**, the z coordinate of a 3D frame, else 0.
  - **Occlusion group**: `ground` < `standing` < `weather` < `emphasis`. Every projected entity is
    `standing`.
  - **Depth key**: occlusion group, then nearness to the viewer (x − y), then elevation, then object
    id.

  A bound entity takes its footprint and anchor from the reviewed atlas entry for its
  `assetId`/`animationFamily` (`assets/reviewed`, served by Vite). Anything else draws as a
  placeholder marker with a 600 × 600 mm footprint. The family is the projection's: the runtime chooses
  it from the actor's committed activity ([realtime projection](../../../docs/protocols/realtime-projection.md#snapshots-and-ordered-patches)),
  and a changed family replaces the sprite with the new strip.
- **Pick order.** `pickOrder` lists the entities nearest first. Drawing uses the reverse order.
  Pointer, touch and keyboard picking all resolve in this order. A pointer picks the first candidate
  within 12 px, and the entity list in the shell is in the same order. A touch tap uses a 24 px
  radius (§4.4). A repeated tap within 8 px on the same candidate set picks the next candidate and
  wraps around.
- **Movement.** A committed move is drawn walking, interpolated over 400 ms whatever its length,
  when the entity's committed movement carried it: the projection's `movements` entry for the
  entity is active, or differs from the previous projection's (a new segment, or the one that just
  completed or was interrupted). Any other pose change is a cut, however short: a teleport, a
  respawn, a pose set outside movement, or a change of frame. There is no physics engine.
- **Environment.** Lighting and weather derive only from the committed projection, never painted
  highlights in the art. With no lighting environment derived, night is before 06:00 or from 18:00 on the
  HUD's 24-hour face: the first and last quarter of the pack's day length (`setDayLength`), or of the
  canonical 86 400 000 ms day when the pack declares none.
  Derived `effects` bind reviewed `<assetId>/<animationFamily>` strips and poses. Puddles show
  while `rainIntensity` is above zero, above shadows and below standing bodies; when rain ends they
  fade over 400 ms, or vanish immediately under reduced motion. Lantern and window sources light
  at night. Hidden effects stop animating; reduced motion holds shown effects at frame 0.
  The text path states the same conditions as `Puddles: <count or none>` and `Lights: <lit roles, or off>`.
- **Labels.** Only the selected and the hovered entity are labelled on the canvas, so labels never
  pile up. The text path lists every label. The pill and label text draw on their own layer: the
  low tier, whose scene pass is a quarter of the canvas, draws that layer in a separate pass at the
  canvas's full resolution and composites it over the scene, so the text stays legible at every
  tier. The medium and high tiers draw it in their full-resolution scene pass.
- **Selection.** The renderer draws it from projection data, never into art (decisions, in
  `SELECTION` and the token constants of `renderer.ts`): a 2:1 ellipse at the feet (32x16, 3 px
  stroke, 0.18 fill) with two wider glow ellipses (40x20 with a 6 px stroke at alpha 0.35, 48x24 with a
  10 px stroke at alpha 0.15), all in the `--cg-v1-primary` token; and a pill with fully round ends
  filled with `--cg-v1-panel` (`rgb(30 33 22 / 92%)`, so alpha 0.92) and a 1 px `--cg-v1-primary`
  hairline at alpha 0.6, holding the name in 13 px `--cg-v1-text` with 10 px side and 4 px top and
  bottom padding, its bottom edge 6 px above the sprite's anchor height. The ring and pill are built
  once per selected entity, label and sprite height, and later draws only move them. Hover (24x12) and
  focus (40x20) are 1 px ellipses and the hover label is plain text without a pill, so both stay
  lighter than selection.

## Materials, lighting and quality

`WorldSceneAdapter` remains renderer-neutral: no Three.js types enter the presentation or projection
contract. The product uses `WebGPURenderer` (`three/webgpu`) and an orthographic 3D scene. It selects
WebGPU where available and automatically falls back to WebGL2. Materials are node materials and
post-processing uses TSL (`three/tsl`) so both backends compile the same shader graphs; raw GLSL
`ShaderMaterial` and `onBeforeCompile` patches are excluded. Projected atlas entries remain quads. Optional world content can supply skinned meshes and mapped
geometry through the separate renderer contract below, sharing the same materials, lights and post pass.

Atlas material channels belong to the presentation contract. Until issue 66 supplies normal, height,
emissive, roughness/wetness and wind maps, the current reviewed atlas binding is flat albedo.
Missing channels use neutral defaults, rather than extracting a normal, height, emissive mask or
light source from the art's brightness. Light activation and poses come from the derived effects;
clock/weather patches change the light rig without changing world state or rereading art. World-supplied
content brings its own maps through the renderer extension; it does not extend atlas bindings or decide
issue 66's material model.

The live canvas follows its host CSS viewport and requests its device pixel ratio. A ResizeObserver
updates backing storage after layout changes, and the frame loop detects DPR changes. Each tier
caps output pixels by uniformly reducing the effective scale: low 512,000, medium 1,000,000,
high 3,000,000 pixels (issue #184 policy). Width and height round down to whole pixels,
with per-axis minima of 2/32/16 for low/medium/high so every scene and bloom mip target stays valid.
The logical camera contains the original 640×400 view at every host aspect: width is
`max(640, 400 × aspect)` and height is `max(400, 640 / aspect)`. This keeps the fixed
isometric camera's proportions and original world framing. Picking, panning and rain use those same coordinates;
resizing preserves zoom and camera position within the updated pan bounds.
The shell reserves the viewport height minus 260 CSS pixels for the HUD, status and heading, with a 400-pixel minimum;
external compositions own their host size. Auto-height hosts retain a stable initial 400-pixel height.
Texture allocation ceilings are 16/64/192 MiB for low/medium/high, apart from the separate atlas budget.
Resource textures reserve their measured bytes before render-target sizing, so adding content can
reduce effective output scale. Content whose resources leave no room for even the smallest output
is retired as a content-contract failure; the built-in scene and text path remain available.
Host sizing uses the content box, excluding padding, including for auto-height compositions.
These are bounded allocation decisions, not hardware performance claims.

Tier selection (#356, `apps/web/src/quality-tier.ts`) starts from what the device reports once the
backend has started, then moves on sustained frame time:

- **Ceiling.** A software or fallback adapter is capped at low: WebGPU's
  `adapterInfo.isFallbackAdapter`, or an adapter architecture/description (WebGPU) or renderer
  identity (WebGL2's debug renderer string, else `RENDERER`) naming SwiftShader, llvmpipe,
  lavapipe, softpipe, software or Microsoft Basic Render. So is a device without floating-point
  colour targets (WebGL2 `EXT_color_buffer_float`) or whose reported maximum side is below the
  4096-pixel target floor: WebGPU `limits.maxTextureDimension2D`; WebGL2 the smallest of
  `MAX_TEXTURE_SIZE`, `MAX_RENDERBUFFER_SIZE` and `MAX_VIEWPORT_DIMS`. Where the browser reports
  `navigator.deviceMemory`, below 4 GiB caps at low and below 8 GiB at medium; otherwise high.
- **Start.** The ceiling, except that a device reporting no memory (Safari, including iOS Safari
  with WebGPU, and Firefox) starts at medium and earns high from frame time.
- **Limits.** Every tier also clamps each output side to the device's reported maximum side, so
  no tier asks for a target beyond the device's limits.
- **Change.** Only rAF intervals that span a rendered frame on a visible page are judged, so idle
  frames cannot prove headroom, and none while content is loading: content sizes its resources for
  the tier it loads under, so judging resumes only once it is ready. The first 30 intervals after
  start, content becoming ready, any tier change or a return to visible are discarded as one-time
  work (shader compilation, target allocation). Windows of 30 intervals are judged by p95, which
  is over budget from 2 slow intervals. Five consecutive windows above the 33.4 ms frame budget
  (150 intervals, more than #67's 120 measured frames) step down one tier. A contiguous burst can
  make five consecutive windows over budget only by covering the middle three and 2 intervals on
  each side, so a burst shorter than 94 intervals, such as shader compilation when later content
  arrives, never steps down, wherever it falls in the windows. Twenty consecutive windows at or
  below 60% of the budget (20.04 ms, steady 50 fps or better; 600 intervals, about 10 s at 60 Hz)
  step up one tier, never above the ceiling. An up-step followed by a down-step doubles the
  windows the next up-step needs, so a device on the edge does not oscillate.
- **Content.** A step down goes to the next lower tier whose texture ceiling the loaded content's
  resources fit (resource textures with that tier's shadow storage, plus the smallest output
  targets); if none fits, the tier stays. An automatic tier change never retires content that
  loaded fine. Direct `setQuality` calls keep their behaviour.

The window size and counts, the 30-interval warm-up, 60% headroom and doubling are local decisions with the
reasons above; they and the thresholds bound target allocation and shader work rather than make
measured device-class performance promises.

| Tier | Scene target / lighting | Rain particle cap | Bloom | Wind | Puddle reflections |
| --- | --- | ---: | --- | --- | --- |
| low | half output size, Lambert diffuse | 0 | off | off | off |
| medium | output size, Standard PBR | 64 | half-size targets, strength 0.08 | on | off |
| high | output size, Standard PBR | 192 | full-size targets, strength 0.12 | on | stencil-masked mirrored sprite geometry |

Wind sways only an atlas sprite whose presentation binding declares `sway: true` (the pack's
`presentation.json`); an asset's name or kind never decides it. The fixture world declares it on
its growing herb (`plant`) and its cedar (`tree`); its lantern does not sway.

All tiers retain projection-driven lights, emissive, lit geometry and fog. Low uses Lambert node
materials to avoid Standard's GGX/Fresnel specular work, and a half-resolution TSL scene pass to
shade 75% fewer scene fragments on software/limited devices. This is a local budget policy, not a
change to the logical camera, picking coordinates or text path. Labels use the effective full output resolution. Medium and
high retain full-resolution PBR and wet specular. Tier changes preserve common material state,
dispose replaced materials and restore puddle roughness when returning to PBR. Bloom radius is 0.2 and threshold 0.8. These tuning values
are renderer decisions for restrained glow, replacing the bake-off's over-strong bloom. Reflections
are a bounded visual approximation, not a physically complete reflection pass. Frame time
changes tier as described above. Reduced motion freezes animation independently of tier. Tier policy is local presentation
state and never writes a projection or runtime command.

Bloom and tone grading are separate from source emission. Warm sources use `0xffb966` with
emissive intensity 0.45 and a declared linear luminance range of 0–0.45 before grading
(`EMISSIVE_LUMINANCE`); ACES tone mapping uses exposure 1. The bound is a tuning decision, not a
physical photometric claim. Lantern/window light must retain its color instead of becoming white. Every tier requires a golden comparison, including tiers
without bloom. Run captures through `pnpm run qualify:wave4` and retain its evidence; a spike
screenshot or an unrun golden is not product qualification. ANGLE D3D11 and ANGLE GL over D3D12
are the required hardware targets. Their working bake-off paths are evidence for the selection,
not revalidation of the integrated adapter. CI's SwiftShader path supplies product correctness
evidence when its journey runs; physical GPU timing is reserved for the maintainer step.

### Flashback picture-in-picture

A flashback (issue 273, `src/flashback-pip.tsx`) plays the journaled frames the runtime returns
for a past moment in a second `ThreeWorldSceneAdapter`, picture-in-picture over the corner, while
the live scene keeps running. Each frame is a committed `SceneProjection` passed to
`loadSnapshot`; the PiP never receives patches, cues or selection and emits no intent. It runs with
reduced motion, so it draws each journaled state as it was and never a position between two of
them. It steps one frame every `FLASHBACK_FRAME_MS` (400 ms, the live `INTERPOLATION_MS`, so a
frame lasts as long as one committed move draws live; at most 17 frames play in under 7 s), and
can be paused, played, scrubbed with its **Flashback frame** slider and replayed from the start.

The live renderer reports its tier through the adapter's optional `onQualityTier`, and
`FLASHBACK_PIP_BUDGET` (`src/quality-tier.ts`) sets the PiP's CSS size from it:

| Live tier | PiP canvas |
| --- | --- |
| low | none |
| medium | 320 × 200 |
| high | 480 × 300 |

Low has none because it is the tier a device or a struggling frame rate drops to, where a second
renderer would cost the live view; the sizes are a half and three-quarters of the renderer's
640 × 400 logical view. With no live canvas (text fallback, canvas unavailable) there is no PiP
canvas either. The frame captions and the flashback's text summary remain at every tier. A PiP
that loses its device or refuses a frame is destroyed and says so, and stays off until the
flashback closes; the live scene is unaffected. The flashback keeps the lowest live tier seen while
it is open: a live step down to low removes the PiP until the flashback closes, so a live tier that
recovers cannot recreate it mid-replay or on a later chain step, retry or back.

What the PiP itself adds is `FLASHBACK_PIP_LIMITS`, passed as the adapter's optional sixth
argument (`RendererLimits`): its own governor's ceiling is low, so it renders at low quality (no
bloom, a quarter of its fragments shaded, low's 512,000-pixel output cap and 16 MiB render-target
ceiling) whatever the live tier, at a pixel ratio of at most 1, so its output is its CSS size. It
loads its own copy of the content's atlas and material textures, which the material delivery
budget holds to 32 MiB, and runs one more animation-frame loop. That loop draws only when the PiP's
journaled frame, size, tier or content changes (`stillFrames`), never once per animation frame
while it holds still, so a paused or finished replay costs the live view no draws.

A flashback builds that renderer once (`FlashbackStage`) and keeps it while it is open: stepping
back through causes, retrying a step or going back loads the new moment's frames into the same
renderer, so walking a chain never builds another device, shader set or texture copy. Closing the
flashback, a moment shown without a PiP budget, a lost device or a change of content releases it.

On a wide shell the PiP sits over the rail's lower corner and the rail reserves its height at its
foot, so the rail's last rows scroll clear of it. Below 1200 px the flashback panel is a sheet
over the lower half of the viewport (at most 50vh), above the rail and feed sheets, with the PiP
inside it; the live scene stays in view above it, and an open Why overlay steps aside until the
flashback closes.

## World scene content v1

[`RendererContent`](../src/renderer-content.ts) is a separate, versioned renderer contract, outside
world presentation v1. Supply an optional fifth argument to `new ThreeWorldSceneAdapter(parent,
ready, unavailable, report, content)` (a sixth, `limits`, caps a second renderer's tier and pixel
ratio; see [Flashback picture-in-picture](#flashback-picture-in-picture)). Omit it for the existing rendering path, including its existing
sprite ordering. Packs do not declare models; the platform never discovers content from pack data.
A composition root explicitly imports trusted world code. This is a visual extension, not a sandbox
for hostile JavaScript.

`content.version` is exactly `1`. After backend initialization, the renderer calls `create(context)`;
it may return a promise. The result owns a `THREE.Group` named `root`, an `update(frame)` function,
and an optional `dispose()` callback. Loading does not block the projected scene. The renderer owns
attachment, rendering and retirement of the root. A rejected load removes only content, leaving the
canvas, committed projection and shell working.

The context supplies these values:

| Value | Meaning |
| --- | --- |
| `THREE`, `TSL` | Curated constructors, constants and node helpers from the renderer's pinned Three.js installation. The same module also statically exports the full `THREE` and `TSL` namespaces for additional named use. |
| `backend` | The selected `webgpu` or `webgl2` backend, after initialization. |
| `signal` | Aborted on content failure or adapter destruction; use it to retire asynchronous work. |
| `qualityTier` | The renderer's quality tier when `create` is called. |
| `loadModel(gltf, url, entry, tier)` | Fetch a reviewed `.glb` and parse it with the entry from `models.json`, rewriting side-image uris to their reviewed files and requesting only the images the tier draws. Returns the parsed GLTF. |
| `place(object, { x, y, elevation? })` | Set a content anchor in the projection frame's metres; elevation defaults to zero. |
| `loaders({ basis, draco })` | Asynchronously construct a GLTF loader with Meshopt and Draco decoding and the renderer's shared KTX2 loader, detected against the initialized renderer/backend. `draco` is an explicit URL for matching pinned decoder files; KTX2 uses the transcoder built into the app, so `basis` is not read. |

Import additional library types and values from `renderer-content.ts`, never another installed copy
of Three. A world using this seam accepts coupling to Three **0.187.0** and the renderer contract of
the exact Clockgrove commit it pins. Updating that pin requires rechecking its content. Neither
React nor Three types enter world presentation v1 or the durable projection protocol.

Meshes must use `MeshStandardNodeMaterial` or `MeshLambertNodeMaterial`, with depth testing and
writing, fog and tone mapping enabled. Geometry can be skinned, textured or driven by TSL; a sprite
is a textured mesh, not `THREE.Sprite`. The root may contain groups, ordinary object transforms and
bones. Geometry deformation through `positionNode` is supported. Lights, cameras, scenes, render
hooks and material overrides of the full vertex stage (`vertexNode`), lights, final fragment/output
or backdrop nodes are rejected. The extension receives no renderer, scene, camera, lights,
post-processing, projection, selection or command handles. It cannot replace or retune the product
look. Quality selection converts supported lit materials between Standard and Lambert; world
updates adapt detail to the selected tier rather than choosing another light rig or post pass.
The configured GLTF loader converts decoded materials to lit node materials before attachment.

`place` uses the existing fixed camera: scene X is `(x + y) * 12.5`, scene Y is
`-(x - y) * 6.25 + elevation * 12.5`, and depth is the real depth
`(x - y) * 6.25√3 + elevation * 12.5/√3` (see Real depth above). It sets local scale to
`(12.5, 12.5, 12.5)`. Local content geometry therefore uses screen-aligned metres on all three
axes, Y upward and Z toward the camera, with no depth compression (#266 removed the earlier 0.01
local depth scale); rotate model geometry within an anchor group when needed. Local Y zero is the
feet/ground anchor, not a separate physical ground simulation.
With content attached, projected bodies write anchor depth too, so opaque and alpha-tested
content interleaves with projected sprites through the same depth buffer. Normal maps affect the
shared lighting; a TSL `depthNode` can apply a world-supplied per-fragment depth map. Content is
absent from `pickOrder`, pointer candidates, selection and keyboard navigation.

Each update receives a fresh read-only frame value: `backend`, `qualityTier`, `reducedMotion`,
`simulationTime` (bigint), copied `weather` and `timeMs`. The latter is absolute visual milliseconds,
**zero** under reduced motion, matching atlas frame zero. Set animation mixers from that absolute
time instead of accumulating independent deltas. Clock and weather remain renderer inputs read
from the loaded committed projection; content cannot mutate them. The renderer's frame cadence,
p95 sampling and automatic tier changes include content work, including under reduced motion. `metrics.contentUpdateMs` records
update cost, while `textureBytes` includes content textures alongside render targets; atlas pages count
in `atlasTextureBytes`.

Stable failures are `content_load`, `content_contract`, `content_update` and `content_draw`.
`metrics.contentStatus` is `none`, `loading`, `ready` or `failed`; `contentFailure`,
`contentFailures` and `contentObjects` identify the bounded lifecycle outcome. The `renderer_content`
measurement reports `ready` or the stable failure category, never exception text. On failure the
renderer detaches content, retires its resources and draws the remaining scene again. On destruction,
late async completion is retired too. The renderer disposes root geometries, materials, textures,
skeletons and configured decoder workers; `dispose()` is for other world-owned external resources.
Register textures created inside deferred shader callbacks in the instance’s optional `textures` array;
these cannot be discovered from the persistent material graph. The renderer also accounts for and
disposes these registered textures. Do not share disposable resources with another renderer instance.

The generated [fixture content](../../../worlds/fixture/renderer/content.ts) supplies a looping
skinned model and a sprite with normal and depth maps. Its [standalone page](../../../worlds/fixture/renderer/index.html)
loads a [committed snapshot](../../../worlds/fixture/renderer/snapshot.json) and offers time, rain,
motion and tier controls without a world session. The existing
[renderer browser journey](../../../tests/ci/renderer-content.journey.browser.test.mjs) proves the seam
under both software backends. Software rendering establishes correctness, not physical GPU timing.
See [external renderer composition](../../../docs/protocols/world-presentation.md#external-renderer-composition)
for the pinned-checkout recipe and frame capture.

### Content lights and shadows

Content may opt into renderer-owned local lights and scene-light shadows. This is additive to
content v1: omitting the optional fields preserves existing content and capture output. Arbitrary
Three light objects remain invalid in the content root. Light descriptors are presentation data;
the renderer owns the actual lights, tier selection and GPU resource retirement.

| Tier | Active content lights | Directional shadow maps | Map side |
| --- | ---: | ---: | ---: |
| low | 2 | 0 | 0 |
| medium | 4 | 1 | 512 |
| high | 8 | 2 | 1024 |

The instance's optional `lights` array contains `{ position: [x, y, z], colour,
intensity, rangeMetres }` descriptors. Positions are screen-aligned metres relative to the scene
origin, with all three axes scaled by 12.5, the same real depth as `place`.
`colour` is `#rrggbb`, intensity is nonnegative, and range is positive. All numbers must be
finite. Admission uses array order, up to the active tier's cap; extra valid descriptors remain
inactive. At most 64 descriptors are accepted. Absolute position components and intensity are
bounded by 1,000,000, and range by 100,000 metres. These defensive #184 presentation limits
bound validation work and avoid overflow; invalid values fail the content contract.
Descriptors can change during `update`; the renderer revalidates them before rendering.

The instance's optional `contacts` array grounds content the same way projected bodies are
grounded: `{ x, y, elevation?, widthMetres, depthMetres }` in frame metres, as `place`: the shape lies at the
point's real depth, elevation included, so it grounds content on a raised surface too. Projected
bodies' contact shapes likewise lie at their placement's real depth. A contact moves only when its
descriptor changes. At most 64 are accepted. Coordinates and elevation are bounded by 1,000,000, and widths and depths are positive
and at most 1000 m. The renderer revalidates them on every update, like `lights`; invalid values fail
`content_contract`. Each draws the contact shape below on every tier and retires on content failure.
`metrics.contactShadows` counts the projected bodies' and content's contact shapes. The fixture
content grounds its model and sprite this way.

The instance's optional `shadows: true` enables content mesh `castShadow` and `receiveShadow`
flags and floor shadow reception. Meshes choose their flags individually; the renderer bounds
scene directional shadow maps by tier. Omission or `false` disables participation. Point lights
from descriptors illuminate surfaces. Only the key lamp may allocate a point-light shadow cube map,
at the tiers that hold one (see Lamp shadows). The standalone fixture opts in with `?lighting`.

These are explicit #184 visual policy decisions to bound per-fragment light work and shadow
allocation. The lower tier retains local illumination with shadow passes disabled. Existing
projection lights continue to follow committed time-of-day data. Content illumination reaches
other lit content and the ground; shadow participation is opt-in and uses scene directional
lights. Content does not choose another camera or replace the scene light rig.

Shadow storage conservatively reserves 12 bytes per map pixel before choosing viewport dimensions
and counts in `textureBytes`: 3,145,728 bytes at medium and 25,165,824 at high when both scene
directional sources are present. `metrics.contentLights`, `shadowMaps` and `shadowTextureBytes`
report active admission and reserved storage. Shadow coverage follows the fixed camera and zoom
using the radius of the visible floor (the visible rectangle's half-width and twice its half-height,
since the tilted floor adds √3 of depth per unit of height) and 128 logical pixels of caster margin.
The light target sits on the floor under the view centre; the source distance is the larger of
1000 or coverage radius plus 128, with near 0.1 and far distance plus radius plus 128. Bias is -0.0001.
These are explicit renderer presentation choices for #184, bounding coverage while limiting acne.
Tier changes, content failure and destruction retire unused light and shadow resources. The
frame-cadence tier changes include the cost of content lights and shadows. Software
backend fixtures establish correctness and bounded allocation. Per the owner’s 2026-11-11
decision in #184, software-GPU traversal plus these tier budgets as policy close this Objective.
Physical desktop/recent-phone timing comes from the owner’s quality-lab runs in raccoon-world#45
and the Clockgrove-renderer follow-up filed when it closes.

### Grounding and one picture (#266)

Every projected body has one renderer-drawn analytic contact shape on the floor under its anchor,
the same on every tier including the low phone floor. It replaces the flat canvas ellipse, which
ignored fog, tone mapping and depth. The radius comes from the footprint (span = width + depth).
Opacity is a core of 0.3 fading out by 45% of the radius plus an ambient halo of 0.22 fading from
25% of the radius to the rim, so 0.52 at the centre (`CONTACT` in `renderer.ts`). It is drawn with
the scene's lit node material in black (Lambert at low, Standard above), so fog, tone mapping, the
grade and the depth buffer treat it as they treat the set. Content in front hides it.

| Tier | Grounding | Key-light shadow maps for cast and set | Key lamp | Per-body draws |
| --- | --- | --- | --- | --- |
| low | contact shape | none | stand-in | 1 contact shape (+ 1 stand-in near a lamp) |
| medium | contact shape + key-light map | 1 × 512 when active | stand-in | contact shape + 1 shadow pass (+ 1 stand-in near a lamp) |
| high | contact shape + key-light maps | 2 × 1024 when active | stand-in; cube map 256 under the lab trial | contact shape + 2 shadow passes (+ 6 lamp faces under the trial) |

Maps are active only when content opts in with `shadows: true`. Then every projected body casts into
and receives the same key-light maps as the set. Its silhouette casts through the alpha-tested
sprite, double-sided (`shadowSide`) so a camera-facing card casts from either side. A card
stands for a body of its footprint depth, so its received-shadow lookup moves toward the key light
(the brightest shadow-casting light) by half that depth, at least 0.5 m
(`BODY_SHADOW_MIN_LIFT_METRES`), in scene units. The lift is the same on every tier and zoom, and
moving along the light keeps the lookup over the body's own floor point, so a shadow crossing the
floor at its feet falls on it while its own card does not shadow it. Floor and content keep bias -0.0001. With no active maps, neither cast nor set gets
shadow maps. No tier treats them differently.

Cast and set share ambient, directional and point lights, fog and the grade. The post pass (bloom,
grade, low-tier label composite) applies to the whole scene, never to the set alone. Rim light is
presentation data with a per-tier budget. The budget is none on every tier today, the renderer draws
none, and content code may not add one, because the projection does not tell cast from set.
Painterly worlds carry painterliness in their textures. No screen-space filter applies to the set
and not the cast. The contract is in
[one picture](../../../docs/protocols/world-presentation.md#one-picture).

A later part of #266 brings top-tier screen-space contact shadows, ambient occlusion and probe-lit
indirect light (with #242's AO and probe pieces).

### Surfaces (#267)

The feed's `surfaces` are facts: settled channels, bands, mark capacity and marks. `lookScene` in
`apps/web/src/scene-look.ts` derives the looked surfaces from them and the installed pack's
presentation `surfaces` (each labelled zone's label, the treatments of its current bands, its
sentence and the tier decal budgets, by the rules in
[surface treatments](../../../docs/protocols/world-presentation.md#surface-treatments-267)), and
refuses a presentation whose decal budget cannot hold the projected labelled zones' marks, naming
`surfaces.decals.<tier>`. The renderer draws the looked surfaces, never stored: `surfaceLook` in
`apps/web/src/world-scene-adapter.ts` (the renderer-neutral bridge) computes it from them, the current quality tier and the seed
`<worldId>/<timelineId>`, and the renderer rebuilds the meshes only when that look (or an object host's
position) changes. A world without surfaces, or without presentation surfaces for its pack, draws nothing.

- **Level layers.** Each zone gets one floor-lying tint layer per current band treatment at the current
  tier (tint, opacity). A region zone is a quad over its rectangle in the projected frame; an object
  zone is an ellipse at the drawn object's foot, as wide as its contact shape. A zone whose host is not
  drawn is skipped.
- **Close-range decals.** Recent marks are thin strokes drawn only at camera zoom at or above
  `CLOSE_RANGE_ZOOM` (1.5, a decision: between the default zoom 1 and the default maximum 2). A stroke is
  4-12% of the zone's shorter side long, its opacity 0.35-1 by the mark's intensity, its angle from
  FNV-1a of the seed, zone, mark time and point, and its colour the tint of the zone's last current
  treatment that draws marks, so replay, catch-up and flashback frames draw the same picture.
- **Budget.** The tier's decal budget bounds the strokes. Decals it withholds are counted in the scene
  metrics (`surfaceDecalsWithheld`), which is zero for a conforming pack; `surfaceZones` counts the
  zones drawn and `surfaceDecals` the strokes on screen: zero below `CLOSE_RANGE_ZOOM`, where the decal
  group is hidden.
- **Text path.** The text view lists each zone's sentence under "Surfaces" and announces a new or
  changed sentence.

### Lamp shadows (#266)

The key lamp is the brightest admitted content light (`lights`, the first on ties, intensity above
0). Only it casts; other content lights and projected lamps illuminate without shadows, for cast and
set alike.

| Tier | Lamp shadow | Storage |
| --- | --- | ---: |
| low | stand-in on every contact shape | 0 |
| medium | stand-in on every contact shape | 0 |
| high | stand-in; key lamp cube map, side 256, when admitted | 0; 4,718,592 bytes with the map |

The decision (Kirk, 2026-11-11) puts the lamp map at the top tier if the quality lab's frame cost
allows. Until the lab reports, no tier's budget admits it (`lampShadowMaps` is 0 everywhere in
`SCENE_QUALITY` and `scene-budgets.json`), so every tier draws the stand-in. High sizes the map
(`lampShadowMapSize` 256), and the adapter's `setLampShadowTrial(true)` admits it there, so the lab
can measure its frame cost; a lab result that holds it sets high's `lampShadowMaps` to 1.

Where the map is admitted and the set opts into shadows (`shadows: true`, the same condition as the
key-light maps), the key lamp's point light casts a cube shadow map (near 1, far its range).
Projected bodies cast into it with the silhouette they cast into the key-light maps, and content
meshes cast and receive as their flags choose. A body's lookup in the lamp map moves toward the lamp
itself by the body's lift, not along the sky's key, so the lamp finds the body's own card on neither
side. Its storage, 6 faces × 256² × 12 bytes, counts in `shadowTextureBytes` and in
the texture ceiling before viewport targets are sized. Tier changes, a new key lamp, content
failure and destruction retire it.

Everywhere else a key lamp shines (wherever no lamp map is admitted or the set does not opt in), every contact shape,
the projected bodies' and content `contacts` alike, gains a stand-in: a soft dark decal on the floor
starting at the contact point and pointing away from the lamp's floor point. It lengthens from one
to three contact spans as the lamp's height above the floor shrinks against its distance, and its
opacity is 0.3 scaled by (1 − d/range)², none at or beyond the lamp's range. It moves and retires
with its contact shape. With the lamp map active, no stand-ins draw. Stand-ins are placed each frame
only while a key lamp is lit or a stand-in still shows.

`metrics.lampShadowMaps` (0 or 1) and `metrics.lampStandIns` report what is drawn.

### Occlusion and reveal (#266)

Occlusion is depth-true by default. Whenever world content is attached, every projected body tests
and writes depth, so a character walking behind a trunk or a post disappears and walks out the other
side. Nobody is faded or outlined for being hidden, except the selected character. Following a
character to another space ends by selecting it there, so the followed character is the selected one.

The content instance's optional `occluders` array is the world presentation data for this policy:
`{ object, kind, label }`. `object` is an object inside the content root. `kind: "fade"` marks content
that may fade (canopies, roofs). `kind: "solid"` marks content that never changes (trunks, posts,
walls). `label` is plain text of 1 to 80 characters that reads after "behind", for example
"the cedar". At most 64 are accepted, holding at most 65,536 triangles in all
(`OCCLUDER_TRIANGLES`), and no mesh outside the fade occluders may draw with a fade occluder's
material, so fading a canopy never fades a trunk or undeclared content. Two fade occluders may share
a material: it keeps one saved original and returns to it when the last of them is restored. They
are revalidated once per update like `lights` and `contacts`. Invalid descriptors fail
`content_contract`. Content without `occluders` is never faded and never reveals anyone.

Each frame, `scene-occlusion.ts` tests the selected body only. Five sample points on its drawn quad
(the centre and the quarter points) cast rays from the camera against the visible occluders'
geometry on the CPU. The body is hidden when three or more are covered. The rays walk the
occluders' triangles (bone-transformed for a skinned mesh), so they run again only on a frame where
the body, the camera, or an occluder's meshes, bones, geometry or visibility changed; a frame where
nothing moved reuses the last answer (`metrics.occlusion.rayTests` counts the frames that tested). Alpha maps, `depthNode`
maps and `positionNode` deformation run only on the GPU, so a quad's transparent corners count as
cover. After a 500 ms dwell the reveal starts:

- fade occluders covering the body fade to 0.25 opacity by alpha hashing, which keeps depth testing
  and writing on, so the faded set still satisfies the content material contract and sorts with
  the cast (their alpha test scales with the opacity, so a cut-out keeps its shape);
- when a solid occluder covers the body, a faint silhouette shows: the body's shape in the scene
  accent at 0.35 opacity, drawn only where something nearer covers it (depth test `GreaterDepth`)
  and that nearest surface is a solid occluder's. While it shows, solid occluders set stencil bit 2
  (`SILHOUETTE_STENCIL`) where they draw, and every body and faded occluder clears it where it
  draws, so the silhouette never shows over a faded canopy's surviving pixels or a character in
  front. The puddle reflection keeps stencil bit 1;
- solid occluders never change.

Both ease over 400 ms (`INTERPOLATION_MS`), instantly under reduced motion. They ease back when the
character walks out, the selection changes or content goes. A tier change restores faded materials
first, and a reveal still due starts again after its dwell. `onOcclusion(handler)` reports
`{ objectId, behind }` when a reveal starts or its main occluder changes, and `undefined` when it
ends. `behind` is the label of the occluder covering most samples. The shell's text path shows
`occlusionText(label, behind)` ("Ada is behind the cedar.") under the entities heading while a
reveal lasts. `metrics.occlusion` reports `hidden`, `revealed`, `behind`, `faded`, `silhouette` and `rayTests`.
The reveal costs the same on every tier (`occlusionReveal` in `scene-budgets.json`). The fixture
opts in with `?occlusion`: its model is a solid occluder ("the fixture post") and its sprite a fade
occluder ("the fixture canopy").

Deterministic captures change with grounding. They are re-approved through the capture review
workflow (`tests/visual/approved-captures.json`), not by CI.

## World audio (#474)

`src/world-audio.ts` plays a world's audio through Web Audio; the HUD's `SoundControl` drives it
from the committed projection, on the canvas and the text path alike, and never changes state. It
fetches the reviewed output's `audio.json` once
([pipeline](../../../packages/assets/docs/pipeline.md#audio)); a missing or malformed index means
no audio and no control.

- **Start.** No `AudioContext` exists until the viewer's first user-activation event anywhere on
  the page: `pointerup`, `touchend`, `click`, or a `keydown` other than Escape (HTML's
  activation-triggering input; `pointerdown` activates only for a mouse, so a touch would not count).
  Nothing plays before it. The context is then created and resumed, clips are decoded and the
  soundtrack starts. Each later activation asks a context that is still not `running` to resume
  again (iOS Safari resumes only inside a gesture); the listener goes once it runs.
- **Renditions.** Each clip plays its Ogg Opus rendition where `canPlayType("audio/ogg;
  codecs=opus")` answers, else its AAC-LC `.m4a`; the master WAV never ships. Loop points are
  master frames: `loopStart`/`loopEnd` are `frame / masterRate + paddingStartFrames / renditionRate`
  seconds, the frames rescaled to the rendition's rate and offset by its encoder padding, and every
  source starts at `paddingStartFrames / renditionRate`, so the loop stays sample-accurate in
  either rendition. The fixture soundtrack loops 0.5 s to 2.5 s.
- **Buses.** The soundtrack loops on the music bus; one-shots play on the effects bus, each through
  an equal-power `PannerNode` at its actor's position at the sound's moment, interpolated between
  the two projections' committed poses (audio X east, Y up, Z south, in metres; inverse distance,
  full level within 2 m and rolloff 1, -6 dB per doubling beyond it, both decisions), with the
  listener at the mean position of the newer projection's entities. Both buses feed a master gain.
- **Cues.** The client derives the cues from the feed's facts and the pack's `audio` events, in
  event order then the feed's entity order: a `move` event cues each actor with a movement from its
  `startedAt` (with `until` its `endedAt`), an `arrive` event an actor whose movement completed at
  its activity's target, from its `endedAt`; an event with `actions` only for those activities.
  Between two applied projections it plays every cue moment `t` of the newer looked projection's
  `audio` with `previous < t <= next` simulated time: a cue's `since` and, with `everyMs`, each
  later step before its `until`. The first projection is a baseline and plays nothing. Each sound
  starts after the newer projection arrives, delayed by its moment's fraction of the simulated
  interval times the audio-clock time since the previous projection was presented (at most 1 s, a
  decision), so footsteps 400 ms apart stay 400 ms apart. A moment more than 1 s of simulated time
  before the newer projection (a reconnect, a hidden tab) is not played, a decision, and not counted
  as a drop. A variant set picks the member `FNV-1a(objectId, event, t) mod n` (a decision) among
  the members other than the actor's previous pick for that event, so it never repeats immediately.
  Picks advance on every applied projection, before the first gesture and while muted too, so a
  replay of the same committed projections picks the same members at the same moments.
- **Flashback.** A [flashback](#flashback-picture-in-picture) is silent: it draws its journaled
  frames only, and `SoundControl` follows the live projection alone. "Replay" here means the same
  committed projections presented again.
- **Budgets.** The renderer's quality tier (`low` until it reports one) selects `audio.json`'s
  `tiers` budget. On the first gesture and on each projection and tier change it keeps, greedily, the
  clips whose estimated decoded size (duration × rendition rate × channels × 4 bytes) fits
  `decodedBytes`, in priority order: the soundtrack first, then the highest priority a current cue or
  the index's `presentations` events give a clip (so an arrival's clip is ranked before its actor
  arrives), then id, with clips no event names last. Kept clips not yet decoded are decoded; decoded
  clips no longer kept (a tier downgrade, a higher-priority need) are evicted. The soundtrack holds one of the `voices`; a one-shot
  over the voice budget stops the lowest-priority playing one-shot below its own priority, else it
  is dropped. A sound whose clip is not kept, or that finds no voice, is counted (`droppedSounds`);
  one whose clip is still decoding is skipped.
- **Mute.** The HUD's **Mute sound** toggle (`aria-pressed`) sets the master gain to 0 and plays no
  one-shots; the choice is kept in `localStorage` under `clockgrove.audio.muted` for the viewer's
  browser profile.

`apps/web/test/world-audio.journey.contract.test.ts` follows a walking, then eating actor from the
feed's movement and activity facts through the patch reducer and the client's look to a recording Web Audio double; the dev-world Chromium
journey checks the gesture start, the decoded Opus loop points and mute surviving a reload.

## Budgets (§9.3)

[`scene-budgets.json`](../scene-budgets.json) records each limit with its source or decision.

| Budget | Limit | Checked by |
| --- | --- | --- |
| Initial JS (gzip, every built chunk: entry plus scene chunk) | 512 000 B | `tools/scene-budget.mjs` in `pnpm check` |
| Reviewed asset bytes | 256 KiB | `tools/scene-budget.mjs` in `pnpm check` |
| Texture memory, apart from atlas pages | 16/64/192 MiB low/medium/high | Renderer content journey, golden states |
| Atlas page texture memory | 32 MiB | Material selection, `apps/web/test/material-delivery.journey.contract.test.ts`; not measured in a browser |
| First scene render | 2 500 ms | Renderer content journey |
| Frame time, 95th percentile | 33.4 ms | Renderer content journey |
| Entity count | 256 | Renderer content journey |
| Patch application | 8 ms | Renderer content journey |
| Reconnect, from observed drop to ready | 3 000 ms | Reconnect schedule, `packages/client/test/stream-convergence.journey.contract.test.ts` |

The renderer content journey (`tests/ci/renderer-content.journey.browser.test.mjs`) measures the
runtime budgets on both backends from the adapter's `metrics`, on its fixture page: the first render,
the latest 120 frame intervals, texture bytes, the drawn entity count, and the median of
nine patch draws of a committed snapshot on the same scope. These are local checks on the CI runner.
They are not a measurement on the supported laptop baseline. Its page loads no atlas, and no
browser test measures `atlasTextureBytes`: material selection keeps the material pages it chooses within
the limit (`MATERIAL_DELIVERY_BUDGET`), and page indexing and continuation are proven at build time
(`packages/assets/test/atlas-pages.journey.test.ts`). The reconnect budget is not measured as
wall-clock time: it is the client's first reconnect delay plus the join and snapshot; the client's
reconnect schedule is proven without a browser, and the runtime's resume from the acknowledged revision by
`apps/runtime/test/scene-delivery.postgres.test.ts`.

Frame time is the unsmoothed interval between animation-frame callbacks, bounded to the latest
120 samples. It measures visible cadence, not GPU-complete latency. The bake-off's reference
GPU-complete numbers are separately sourced in `scene-budgets.json`: on the RTX 2060 SUPER at
960×540 DPR 1, high-tier Three.js WebGL2 spike camera pans measured p50/p95 1.8/2.0 ms under Windows
Edge/ANGLE D3D11. The WSL2 ANGLE GL-over-D3D12 path also rendered successfully. These are
spike measurements; product measurements on the owner's box remain a maintainer step after merge.
CI runs both WebGPU and forced WebGL2 under SwiftShader and records the actual backend and
adapter with each check.
SwiftShader proves correctness and is never performance evidence. Hardware WebGPU,
ANGLE D3D11 and ANGLE GL over D3D12 require real-GPU maintainer validation, including the fallback
framebuffer behavior identified in the spike. Product GPU-complete timing remains a maintainer step.
Multisampling is off. Texture accounting conservatively includes the renderer output
RGBA16F/depth-stencil target, the tier-scaled scene pass, the low tier's full-resolution RGBA16F
label target, the scaled bright target and both five-level bloom chains (Three r187 allocation
layout), plus generated UI and content textures, in `textureBytes`. `atlasTextureBytes` is the
decoded size of every atlas page Texture: each page the index lists and each selected material page.
WebGPU device loss follows the same text fallback as WebGL context loss.
After renderer or asset failure, **Retry canvas** creates a fresh renderer and loads
the latest retained reducer projection. The text scene remains available throughout;
retrying does not reconnect the observation or issue a world command. A retry that presents
returns the boot to `scene_ready`; one that fails leaves it at `text_ready`.

The right rail shows a talkable entity's private conversation as chat bubbles under its portrait
and a message box, below the interaction card. The card names the entity's declared voice
(`INTERACTION_DISCLOSURES[mode]`, so a cognitive actor reads "Actor's subjective perspective") and
keeps the same action list whatever that voice is (issue 396); the rail adds Why? for the newest
command the conversation proposed. Below 1200 px the rail is the bottom sheet; it works without the
canvas.

Atlas animation uses per-mesh UVs on one shared Texture per atlas page; each animation's frames index
the page it was loaded from, one rectangle per frame. A frame that names another page's `atlasId`
indexes that page instead (a strip continued onto further pages), and showing it swaps the mesh's
map, and its reflection's, to that page. A frame naming a page the index does not list makes the
renderer unavailable, as a page that does not load does. Three r187's WebGPURenderer allocates
GPU storage per Texture identity on both backends, so cloning textures that share an image would
duplicate atlas storage. Reflections borrow their source texture and copy animated frame UVs; they
dispose their own geometry/material without disposing the borrowed texture. Texture accounting counts
unique material-map Texture identities across the whole scene, including effects, reflections and
generated labels, plus the conservative render-target allocations above; each atlas page counts
once, in `atlasTextureBytes`.

The Recorded Why panel's **Inspect command** action requests the existing operator
causal-chain read under `runtime:world-inspect`. Observation alone shows an explicit
inspection denial. An authorized response displays the recorded command receipt
identity and status; public Why remains available under `runtime:world-observe`.
Closing or changing the panel cancels pending inspection work.

The viewport proof in `tests/ci/renderer-content.journey.browser.test.mjs` exercises
the 390×844 DPR 3 profile on both backends, each tier and live resize.
It asserts backing/scene dimensions and accounted texture allocation. Phone emulation establishes
correctness of the lower tier; recent-phone hardware cadence and GPU-complete timing still need
maintainer qualification. Changed visual digests require the existing capture review workflow.

### Continuous environment

`SceneLighting.environment` optionally supplies `daylight` (0–1), ambient colour and intensity,
background/fog colours and an RGB grade multiplier. The renderer consumes these values on every
projection, including under reduced motion, and multiplies scene colour before compositing the
low-tier full-resolution labels. Changing tier retains the current grade. Omission preserves the
legacy 06:00–18:00 binary environment and white grade. Sun/moon directions and all intensities
remain renderer-neutral data; `gradingKey` labels the phase rather than selecting a
renderer-local preset.

The web client's `defaultSceneLighting` presentation policy (`apps/web/src/scene-look.ts`) uses canonical simulation milliseconds on a
24-hour periodic cycle. Decision for #184: smoothstep over solar elevation ±15° gives two-hour
dawn/dusk transitions centred on 06:00/18:00, with warm sunlight and grading at the horizon.
Midnight/noon retain the existing ambient and directional intensity endpoints; lamps fade with
inverse daylight. RGB colours are rounded to 8-bit channels, while intensities vary continuously.
Lantern/window effect opacity follows daylight; puddles retain their rain policy. This adds only
bounded scalar work per projection, no targets, textures or wall-clock animation. The offline
renderer fixture uses the same policy through its own presentation records and offers a continuous time slider. Final golden approval and physical
phone performance qualification remain separate from this backend correctness proof.

Issue #184 adds bounded content lights and opt-in scene shadows, accounted within tier
texture ceilings and the existing frame-cadence downgrade. The owner’s 2026-11-11 decision
closes this Objective on the software-GPU traversal and tier budgets as policy, including the
working lower phone profile. Physical desktop/recent-phone measurements remain quality-lab
follow-up work in raccoon-world#45 and the Clockgrove-renderer follow-up filed when it closes;
software cadence is not hardware performance evidence. The full-resolution golden states and
exact-digest approvals are retained under `tests/visual/`, reviewed under the owner’s explicit
2026-11-11 delegation. The owner session reviews these captures in the PR before merge.
