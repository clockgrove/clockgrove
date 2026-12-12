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
Without metadata, the name is `in-page`. Every cognitive `ask` must be prepared in the selected run
with the same key, actor and question text so earlier evidence can be retained. Missing or mismatched
questions reject with `INVALID_STEP` before execution; the host remains usable. Interpreted surface
questions need no preparation. `finish()` returns the canonical run and makes the host terminal.

Malformed input rejects with `code`, `path` and `message` before execution. It can be corrected and
resubmitted. Overlapping operations reject immediately as busy; they never queue or cancel an active
operation. An execution failure is terminal and does not promise rollback. Finishing is terminal even
if hashing fails. There are no automatic retries.

The session accepts at most `SCENARIO_LIMITS.steps` (256) steps, retaining scenario recordings until
completion. Existing per-advance input, event and chunk bounds apply. Create another host to start a
new world; this API does not provide an unbounded daemon or resume a finished run.

This host uses the simulator's kernel, rule and scripted cognition paths, without model calls. It has
no persistence, multi-client coordination, authentication or privacy ceilings beyond one trusted
local player. Snapshots include local data and are not multiplayer public projections. A scene
transport is separate from this API.
