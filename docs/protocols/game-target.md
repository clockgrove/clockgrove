# Game target

The [web template](../../templates/game-target/README.md) is the first implementation of
`GameTarget` in `templates/game-target/src/target.ts`. Adapters implement `loadPack(TargetPack)`,
`renderState(SceneProjection)`, `applyCues(Cue[])` and `captureFeedback(record)`. The interface
contains no DOM, browser, file handle or engine SDK types. Godot or Unity adapters supply their
renderer, screenshot encoder and feedback-file sink.

## Authority and loading

The trusted local owner supplies a built artifact plus its exact source, map and presentation
sidecars. The in-page host validates and seeds that source against the artifact;
`SceneProjectionClient` observes it via loopback. The template never mutates projected coordinates.
Movement and quest steps enter through host validation. Hosted authority and persistence remain
outside this local target.

The map names the player as its first actor. Places, objects, collider extents and labels come
from that map. A 3D map projects its first two axes. The canvas is 960 by 640 pixels, a template
viewport decision, with scaled drawing coordinates and unchanged simulation coordinates.
Overhead views fit one aspect-preserving scale and offset to the declared view, every marker and
every collider, so any safe-integer position, inside the view or not, stays on the canvas.
Collider outlines are drawn over entity markers and are at least 16 pixels on screen. Entities sharing
a position nest their markers, with the player innermost and on top, and stack their labels.

For `view.camera: side-on`, the map uses two axes with ground at `y = 0`. Horizontal
positions remain world coordinates; the canvas draws the ground near its lower edge and anchors
residents and props by their feet. Left/right input changes x and publishes facing after its movement start is saved; vertical input
is ignored and off-ground destinations are refused. Walking is bounded by the authored horizontal
extent. Enter or Space selects the nearest entity strictly ahead, resolving equal distances by
entity id. Interpreted props are inspected through an `ask` host step; cognitive residents use
model-free host talk. The resulting caption and highlight are presentation state only. Other views
define no interaction: Enter and Space do nothing there, and the session refuses `interact()`.

## Cues

The presentation sidecar optionally contains one `cues` table keyed by exact world event type.
A cue has optional `highlight` (layout entity id), `soundCueId` and `caption` strings.
Successful steps look up resulting events in this table; the renderer never selects captions or
sound identifiers by event type. A keyboard move's start and arrival steps apply their cues together,
once, so an arrival cue survives the follow-up step. Unmapped events remain silent. Reauthoring the table changes
presentation without code. Graybox sound cues expose identifiers for future audio adapters.

## Feedback boundary

Only test builds bind F to pause and a note dialog. There is no [wall-clock](../world-and-play.md#time) simulation loop.
Session inputs run one at a time in arrival order; relative arrow movement reads position when it
runs. Paused inputs are refused at submission and execution;
pause and feedback still refuse while busy. Escape resumes
without writing. Submitting a nonempty note exports one SDK-resource-encoded JSON `world-feedback/1`
file with pack id/version, player id, note, coordinate strings, tick string, nearest landmark/actor
id and label, a base64 PNG screenshot, and ordered accepted host steps. Tick means host simulation
time. Nearest uses squared distance in all axes; ties sort by internal id.

The local owner is the sole writer. The 4096-character note bound is chosen for short play-test
notes; command history shares the host `SCENARIO_LIMITS.steps` bound of 256. Canvas dimensions bound
the screenshot. Each capture emits one file. The harness owns retention and issue filing; the page
has no GitHub client or credentials. No retries or background writers are introduced.

`replayFeedback` seeds the same pack, replays stored steps through the host, and rejects pack
identity or final tick/position mismatches. Browser proof captures the actual download and verifies
PNG signature, command count and deterministic replay.

## Proof

The package journey exercises the real built-pack, host and client loopback path, cue delivery to
a recording target, and replay of a record the session itself captures. A session's finish runs the
quest's declared variants before its assertions and equivalences, as a scenario run does. `replay:quest`
runs the fixture quest in installed Chromium, saves each step screenshot and captures F-key feedback.
Authored fixture endpoint coordinates and event counts are literal expectations. Errors reach the
exit code. The separate `replay:side-on <evidence-directory>` script launches installed Chromium,
derives a side-on fixture brief and proves horizontal input, ground-aligned rendering,
vertical refusal and facing-based prop/resident interaction with literal coordinate and target
expectations. The short `test/side-on.journey.test.ts` wrapper runs this real built-pack/host/client
proof in `pnpm test` at tier 0. The launcher prefers Playwright's installed Chromium headless
shell, which runs inside the stage sandbox; per-PR CI can use the runner's `/usr/bin/google-chrome`.
No operator proof is needed (issue #1027, maintainer decision 2026-12-13 11:02Z).
Browser/server resources close in `finally`. Browser operations and fixture/build
subprocesses retain their 30-second deadlines. No remote service runs.

## Local confrontations and reload

Encounter panels read the validated world behavior policy. Meet resident moves the explicit player
and resident to the authored landmark through their `brief.travel@1` native movement capability.
Participants already there need no move; an existing walk finishes before the approach.
Pending decisions drain before travel, preserving arrival for the next interaction; a repeated
advance target moves one native millisecond to satisfy strictly increasing scenario advances.
Brief checking bounds encounter travel to one decision interval. A resident engaged in one encounter
refuses another until it ends.
Interact reveals the tell. Wait once opens an opportunity; Act then wins. Acting early or waiting
again loses. Native consequences place participants and record resident memory.

The local owner writes one `clockgrove.local-session` browser storage record with the exact artifact
hash and SDK-resource-encoded ordered host inputs, bounded by the existing 256-step scenario limit.
Reload seeds that artifact and replays inputs before connecting the scene client. Invalid or
mismatched history surfaces an error; Start a new world clears only the record this tab read. This is recoverable local
simulation input, not hosted canonical history. Browser persistence requires secure-context Web Locks
to serialize compare-and-replace across tabs. A stale writer must reload; a failed save restores the
last saved host before reporting the error, so its action remains available to retry. Rendering and
encounter phases publish only saved steps. No retry, timer or background job is added.
The tier 0 real Chromium journey plays both outcomes at the non-origin fixture lamp and reloads
both an opening and the final consequences.
