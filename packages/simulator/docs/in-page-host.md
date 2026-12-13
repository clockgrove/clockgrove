# In-page host

`createInMemoryWorldHost(input, { sha256 })` builds a bounded local world without a server. Import it
from `@clockgrove/simulator`. Supply `{ artifact, source, genesis }`, where `genesis` is the bundle
object returned by `seedGenesis`. Construction validates the pack and compares the complete genesis
with a fresh seeding. A mismatched bundle rejects with `GENESIS_MISMATCH`.

```ts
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
const run = await host.finish();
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
local player. Snapshots include local data and are not multiplayer public projections. The scene port below exposes public scene fields to the local client.


## Scene loopback

The host implements a structural `observe(scope, { projection, ended })` scene source. It emits the
current public projection synchronously, then a detached projection after each successful step.
There is one local-player observer per host; a second is refused. The returned function releases
it. Successful finish calls `ended("completed")`; terminal execution failure calls `ended("failed")`.
An observer exception ends that
observation without rolling back a committed command or making the host terminal.

```ts
import { loopbackTransport, SceneProjectionClient } from "@clockgrove/client";

const client = new SceneProjectionClient(
  scope,
  () => loopbackTransport(host, scope),
  (status, scene) => console.log(status, scene),
);
await client.connect();
await host.step({ kind: "command", key: "rain", type: "world.weather.set", version: 2,
  payload: { rainIntensity: 3000 } });
client.disconnect();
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
backpressure. Closing unsubscribes and suppresses late delivery. No wall clock advances simulation.
The source and transport import no runtime, persistence or Node-only implementation.
