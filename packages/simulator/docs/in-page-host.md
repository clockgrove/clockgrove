# In-page host

`createInMemoryWorldHost(input, { sha256 })` builds a bounded local world without a server. Import it
from `@clockgrove/simulator`. Supply `{ artifact, source, genesis }`, where `genesis` is the bundle
object returned by `seedGenesis`. Construction validates the pack and compares the complete genesis
with a fresh seeding. A mismatched bundle rejects with `GENESIS_MISMATCH`.

The examples assume a built `artifact` and its matching pack `source`. The caller supplies
`sha256(bytes: Uint8Array): Promise<string>`, returning the lowercase hexadecimal SHA-256 of the
exact bytes. Loading pack files and choosing a hashing implementation belong to the embedding game;
the host performs no file or network I/O.

```ts
import { createInMemoryWorldHost, seedGenesis } from "@clockgrove/simulator";

const seeded = await seedGenesis({ artifact, source }, { sha256 });
if (!seeded.ok) throw new Error(seeded.error.message);
const host = await createInMemoryWorldHost(
  { artifact, source, genesis: seeded.value.bundle },
  { sha256 },
);
await host.step({
  kind: "command", key: "rain", type: "world.weather.set", version: 2,
  payload: { rainIntensity: 3000 },
});
const snapshot = await host.snapshot();
// Call finish() after the scene example below to end the run.
```

`step` accepts raw [scenario steps](scenarios.md), including `command`, `advance`, `retry`, `restart`
and `ask`. Each call completes before the next begins. Use an `advance` to move simulation time;
there is no wall-clock loop. `snapshot()` returns detached `{ state, stateHash, events }` without
finishing. The hash covers physical state. Events are ordered records from the latest completed step,
including its rule firings, rather than accumulated history. Reading twice returns the same events.
Snapshot mutations cannot affect the host. Summarised recording retains those latest-step events too.

Optional `scenario` supplies a raw scenario document, its deterministic name, policy switches and
prepared memory questions; no steps execute during construction. Optional `run` selects `main` or a
declared variant. Supply the same metadata, run and steps as `runScenario` for identical IDs and output.
Without metadata, the name is `in-page`. Cognitive `ask` steps normally require a prepared question
in the selected run with the same key, actor and text, retaining earlier evidence. Missing or
mismatched questions reject with `INVALID_STEP` before execution; the host remains usable.
Noncanonical actors with authored `scriptedLines` instead answer directly, without preparation or
its key, actor-membership and text checks. Interpreted surfaces also need no preparation; authored
scripts take precedence over coordinate answers. Canonical actors remain invalid question targets.
`finish()` returns the canonical run and makes the host terminal.

Malformed input rejects with `code`, `path` and `message` before execution. It can be corrected and
resubmitted. Overlapping operations reject immediately as busy; they never queue or cancel an active
operation. An execution failure is terminal and does not promise rollback. Finishing is terminal even
if hashing fails. There are no automatic retries.

The session accepts at most `SCENARIO_LIMITS.steps` (256) steps, retaining scenario recordings until
completion. Existing per-advance input, event and chunk bounds apply. Create another host to start a
new world; this API does not provide an unbounded daemon or resume a finished run.

This host uses the simulator's kernel, rule and scripted cognition paths, without model calls. It has
no persistence, multi-client coordination, authentication or privacy ceilings beyond one trusted
local player. Snapshots include local data and are not multiplayer public projections. The scene port below
exposes public scene fields to the local client. Closing the page loses the in-memory world; this
API has no save/load store or durable command journal. A `restart` step round-trips execution state
in memory, rather than restoring a world after the page closes.

## Scripted Talk

`await host.talk({ actorId: "fixture.keeper", text: "Hello" })` returns `{ text, sources? }` using the
same scripted fixture wording as the runtime. A live cognitive pack actor's Personality supplies its
communication style. The optional `messageCount` is the positive safe-integer count of player messages
in the caller's conversation, including this one; it defaults to one. For example, supply
`{ actorId: "fixture.keeper", text: "Hello again", messageCount: 2 }` for the second-turn wording.
The caller owns progress; no session, transcript or count is retained by the host. The input uses
the runtime's 1024-octet text bound.

Authored `scriptedConversationLines` take precedence: an exact matching line answers the input,
otherwise the first line answers it. What a line says of the world has
[its author as its source](../../../docs/protocols/answer-grounding.md#how-a-speaker-knows) in `sources`, and "How do you know?" says so. Without authored lines, questions ending in `?`, except inputs
whose trimmed text starts with `fixture:`, use an actor's authored disclosure policy and model-free
admitted-memory answer, met by its [regard](../../kernel/docs/deeds.md#regard) for an optional `from`, including `I don't know.` when no memories are admitted. Remaining inputs
use the styled count reply. Each memory it answers with names
[its source](../../../docs/protocols/answer-grounding.md#how-a-speaker-knows), in the words and in `sources`; "How do you know?" gives the sources of
what the actor last told the same `from`. `fixture:snack?` bypasses memory disclosure. The host executes no
fixture tool or command directives and calls no model.

Direct Talk uses English Snowball stemming and accessible direct episodes independently of
learning; prepared `ask` keeps its existing fixture lexical matching. Direct Talk applies the runtime's
default 4,096-token context budget after input and admitted Personality, reserving one quarter for
history unless retrieval scopes exclude `session`. The host stores no documents or transcript.
Ranked memories are admitted in order when they fit; an oversized memory does not exclude later
fitting memories. Disclosure retention is host-only
and limited to actors whose authored retrieval scopes include `actor` (or omit the scope list).
An empty scope list excludes both episodes and beliefs from direct Talk. Eligible direct episodes
remain available independently of learning and retire when maintenance marks them inaccessible;
there is no separate lifetime episode cap that can refuse an otherwise valid simulation run.
Prepared `ask` steps remain available for simulator memory questions. Talk
does not change world state, events or time. The actor must be a live cognitive actor; membership in a perception
policy is not required. Interpreted and canonical surfaces are not supported here.
The same busy and terminal rules apply as for other host operations. Talk is a direct host API;
the scene loopback does not advertise a live Talk action or endpoint.

## Scene loopback

The host implements a structural `observe(scope, { projection, ended })` scene source. It emits the
current public projection synchronously, then a detached projection after each successful step.
There is one local-player observer per host; a second is refused. The returned function releases
it. Successful finish calls `ended("completed")`; terminal execution failure calls `ended("failed")`.
An observer exception ends that observation without rolling back a committed command or making the host terminal.

```ts
import { loopbackTransport, SceneProjectionClient } from "@clockgrove/client";

// Continue with the host constructed above, before calling finish().
const initial = await host.snapshot();
const entity = initial.state.entities[0];
if (!entity) throw new Error("Choose a declared pack space for this empty world");
const scope = {
  tenantId: initial.state.tenantId,
  worldId: initial.state.worldId,
  timelineId: initial.state.timelineId,
  spaceId: entity.spaceId,
};
const client = new SceneProjectionClient(
  scope,
  () => loopbackTransport(host, scope),
  (status, scene) => console.log(status, scene),
);
await client.connect();
try {
  await host.step({
    kind: "command", key: "more-rain", type: "world.weather.set", version: 2,
    payload: { rainIntensity: 4000 },
  });
  await host.finish();
} finally {
  client.disconnect();
}
```

The host validates tenant, world, timeline and declared pack space. It projects frames, entities,
hierarchy, interaction cards, pack identity, routes, movements, activities and surfaces. It exposes
no private cognition. Talk actions are absent because this API has no runtime Talk endpoint;
scripted scenario `ask` still runs through `step`. Local influence cards are enabled for resources.
The local `feedCursor` is the state revision; `audienceHash` is `local:` followed by the four scope
IDs separated by colons. Neither is a runtime authorization or durable-feed cursor.

The transport sends full snapshots through the scene protocol and answers resume with the latest
snapshot, including after completion. Duplicate same-audience revisions already acknowledged on
this connection version are suppressed; an explicit resume starts fresh delivery.
Successful completion releases the source and its deadline, preserving the final ready projection
on a passive connection until `client.disconnect()` closes it. Failure sends `internal_error`;
a source calling `ended()` without a reason retains failure semantics.
The transport retains one unacknowledged snapshot and one latest pending projection; an ack releases
the next snapshot. Missing an ack for the existing 30-second scene recovery deadline closes with
backpressure. Closing unsubscribes and suppresses late delivery. No wall clock advances [simulation](../../../docs/world-and-play.md#time).
The source and transport import no runtime, persistence or Node-only implementation.

## Switching to a hosted world

Disconnect the local client with `client.disconnect()`, then construct a new
`SceneProjectionClient` with the hosted scope and socket factory, reusing the `changed` callback.
The scope and socket factory are fixed when each client is constructed.
`loopbackTransport(host, scope)` and `webSocketTransport(url, protocols)` both implement
`ProjectionSocket`. For an authenticated runtime, use
`(signal) => sceneSocket(hostedScope, credential, origin, { signal })`; `sceneSocket` exchanges the
credential for a ticket and opens `webSocketTransport` with the required subprotocols. Use the
hosted world's scope and credential, as shown in the [client connection guide](../../client/README.md#connect),
and call `connect()` on the new client. The client's projection handling stays the same; this switch
does not transfer the local world's state to a server. Runtime HTTP commands and Talk require the runtime; loopback supplies scene
observation, while local mutations go through `host.step`.

The runtime supplies persistence, participant authorization and per-player privacy enforcement.
The in-page host trusts its one local owner with the entire state, even though loopback emits public
scene fields. Do not use it as a boundary between mutually untrusted players.

## Browser bundle and qualification

`pnpm run build:browser-host` packages the host and loopback transport into one browser ES module,
with no Node built-ins, and records its byte size. `pnpm run test:browser-host` loads that bundle in
Chromium, Firefox and WebKit, executes every Wave 8 frozen scenario command by command, and compares
final-state hashes and conformance goldens. The page also builds the complete scenario bundle with
`runScenario` (also in the module, for this check); its runs must equal the host's byte for byte, and
its size, SHA-256, top-level field hashes and copied values must equal the golden
([conformance](conformance.md)). A mismatch identifies the browser, scenario and step: a command's
step, the step that recorded the first differing event block, the ask steps of differing answers,
`setup`, or "after the last step (finish)" for bundle results and whole-run parts the reference
cannot place earlier.
Per engine, the suite records the cold first tick, the median and maximum of 20 warm one-minute
live ticks, the median of 20 warm six-hour live ticks, and a 30-day simulated month. Only the warm
one-minute median must fit the `1000/60 ms` frame budget; the other timings are recorded, not budgeted.
Each engine's report, `.qualification/browser-host/<engine>.json`, keeps every record of its run,
including those from a worker that Playwright replaced after a failure.
One simulated minute per frame is the fastest expected play speed (operator, 2026-12-13).

This suite runs nightly on main in Qualification, never on pull requests. The repository pins
Playwright and its browsers. For #1013, the operator runs
`pnpm run test:browser-host --project=chromium` outside the stage sandbox on the delivered head
(decision `comment:7670435935`). Firefox and WebKit follow the first nightly after handover
(`comment:7668847469`); the operator records per-engine hashes and timings on the issue.
See the [testing runbook](../../../docs/runbooks/testing.md).

## Local confrontations

A brief with `confrontations` compiles a finite turn-based encounter into the native behavior
policy. Only its declared player has the generated `brief.confront@1` capability. Submit
`confrontation.start@1` with `{id}` through that player capability to interact at the declared
landmark; both participants must be present there. Generated players and encounter residents have
`brief.travel@1`, permitting native `movement.start@1` under their own actor attribution. Move each
participant to the landmark and advance to arrival before starting; this also works for several
encounters at different landmarks. The state phase becomes `tell`, exposing the
policy's authored tell. `confrontation.act@1` takes `{id, action: "wait" | "act"}`: waiting once
exposes an `opening`, acting in the opening wins, and acting early or waiting twice loses.
Both commands use the normal scenario `command` step and required revision checks.

Each encounter resolves once. Progress has exactly one record per authored declaration, and
private memories have at most one record per completed encounter. A completed encounter rejects further actions. No simulation clock or random stream
advances, no injury or inventory is introduced, and no timer or retry is scheduled. Participants
cannot act during an active walk. Outcomes place both participants at their authored destinations
through native reducer events; destinations must be stationary landmarks in the player's frame.

A resolved event creates a direct episode owned by the resident and naming its outcome destination.
Its learned memory participates in later native routine decisions. The authored result text is
retained in bounded `state.confrontationMemories`, linked to the encounter and resident; this is
private cognition and is omitted from physical hashes and public scene projections. The episode
cites the resolved event, which records that same text and outcome. Event replay and re-execution
of accepted inputs reproduce placement and memory. These commands are local simulator capabilities;
they grant no runtime permission.

### Confrontation returns

Comfortable residents otherwise choosing `stay` investigate remembered confrontation `residentTo`
places (active, non-actor, shelterless, same frame), returning if displaced.
Needs, reflexes, repertoire and family safety take priority; active confrontations suppress these
remembered returns. Destinations rank by latest effective memory time, then ref; traces cite
memory. This uses existing bounded cognition and movement, with no new job or record.
