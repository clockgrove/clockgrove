# Executor, reducers and invariants

`createKernel(definition)` binds a pure executor to five registries: commands, events, reducers,
preconditions and invariants. `executeWorldKernel` is the production world kernel built from them.
Every outcome is `{ ok: true, result }` or `{ ok: false, error }`.

## Registering

| Part | Call | Notes |
| --- | --- | --- |
| Command | `commands.register({ type, version, owner, expectedRevision, idempotentNoOp?, validatePayload, handler })` | Keyed by type and integer version ≥ 1, which is the payload `schemaVersion`. The handler emits through `context.emit`, reads `context.workingState()` and returns a `projectionDelta`. |
| Event | `events.register({ type, version, owner })` | |
| Reducer | `reducers.register({ type, version, reduce })` | Exactly one pure reducer per event type and version; reducers define authoritative state. `createKernel` runs `verifyReducers`. |
| Precondition | `preconditions.register({ name, version, commands?, check })` | `check` gets the decoded state, command and payload, runs before the handler, and returns the offending canonical path or `undefined`. |
| Invariant | `invariants.register({ name, version, commands?, check })` | `check` gets `{ initial, state, events }` after the reducers and returns the offending path or `undefined`. |

Preconditions and invariants run in canonical `name@version` UTF-16 order. The first failure is
returned, and its `check` field names it.

## World events

- World reducers are registered in `src/reducers/world.ts` and equal `reduceWorldEvent`.
- Each world event type is registered at its one version: `routine.selected@2`, every other type
  `@1`. Nothing reads another version (see [utility decisions](utility-decisions.md)).
- `WORLD_EVENT_DECLARATIONS` in `@clockgrove/domain` declares each type's roles: `actor`, `target`
  (each a payload path or the attribution's effective actor) and `integration` (bookkeeping a run
  journals once per step, with the quantities that make it material when non-zero).
- Evidence asking who acted, or whether an event is bookkeeping, reads `worldEventRole`,
  `isIntegrationEventType` and `materialWorldEvent`, not payload key names.
- `resource.consumed@1` has an optional `consumerId`, the eater, declared as its actor; the food
  holder `objectId` is the target. The kernel sets it when an actor eats on arriving at food; a
  `resource.consume` command sets it when it names one. The reducer requires it to name an object.

## Expected-revision policy kinds

| Kind | Rule |
| --- | --- |
| `none` | The command's expected revision is ignored. |
| `optional` | When present, it must equal the partition revision. |
| `required` | It must be present and equal the partition revision. |
| `continuation-or-optional` | A supplied continuation's `expectedRevision` is used; otherwise the command's optional value. |

The policy is checked before any handler code runs. A mismatch is `revision-conflict`.

## Idempotent no-op rule

A result with zero events is refused with `empty-result` unless the registration declares
`idempotentNoOp: true`. In the world kernel, `world.advance` and the scheduled `world.decision`
declare it. A no-op emits no event, so it does not advance `simulationTime`; projections integrate
forward from `integratedAt` (see [utility decisions](utility-decisions.md)).

## Provisional event identity

For the event emitted at partition revision `r`, `eventIndex` is `r` and
`eventId = createDeterministicIdSource({ ...ids.seed, eventIndex: r }).next("EventId")`.
`commandId` is the originating command's id. The same input gives the same identities. The commit
owner assigns the persisted identity later.

## Purity and delta verification

- The executor compares canonical snapshots of partition state, payload, random state and id seed
  before and after the handler and reducers. Any difference is `mutation-detected`.
- In `development` and `test` mode (passed as `{ mode }`, never read from the environment) the
  handler's declared delta must equal the reducer-derived delta, else `delta-mismatch`.
  `production` mode skips this comparison.

The kernel performs no persistence.

## Acts on a live state

`{ mode, live }` runs an act on a state its owner keeps live: the partition is not decoded again,
the act's changed rows are written in one transaction, rolled back on a refusal, and the result's
`access` lists the rows read and changed. See [live rows](live-world.md#a-live-world).

A definition's `scope(input)` names what an act reads when it reads only some things and their
place. On a live state that gives places, such an act runs on its place: `decodeInput` gets
`{ whole, state }`, where `whole` is the live state the input must carry and `state` is the place.
The preconditions, handler, reducers, invariants and delta check all run on the place, and only its
changed rows are written. The result's `state`, and a `projectionDelta` whose `delta` is the final
state, are then the whole state after the act, put together from the rows only when first read.
They are getters, so serialise a spread copy of such a result, never the result itself. See
[acts on a place](live-world.md#acts-on-a-place).

## Refusal codes

A refusal is a frozen `{ code, path, check? }`. `path` is a canonical path string; `check` is
`name@version`. Messages, stacks and exception text are never forwarded. Refusals are returned,
never thrown, including from `register` and `createKernel`.

| Code | Meaning |
| --- | --- |
| `invalid-input` | Input, options or payload failed decoding or validation. |
| `unsupported-input` | The stimulus kind is neither `command` nor the scheduled `world.decision`; path `input.kind`. |
| `unknown-command-version` | No command is registered for the type or version. |
| `unknown-event-version` | A handler emitted an unregistered event type or version. |
| `revision-conflict` | The expected revision does not match the partition revision. |
| `precondition-failed` | A named precondition returned an offending path. |
| `invariant-violated` | A named invariant returned an offending path. |
| `delta-mismatch` | Declared and reducer-derived deltas differ (development and test). |
| `mutation-detected` | An immutable input changed during execution. |
| `empty-result` | Zero events from a command that is not an idempotent no-op. |
| `handler-failed` | The handler threw or returned malformed output. |
| `reducer-failed` | A reducer threw. |
| `check-error` | A precondition or invariant threw. |
| `duplicate-registration` | The same type or name and version was registered twice. |
| `missing-registration-part` | A registration lacks a required part or has an invalid one. |
| `unknown-policy-kind` | The expected-revision policy kind is not one of the four above. |
| `missing-reducer` | A registered event has no reducer. |
| `orphan-reducer` | A reducer exists for no registered event. |

Rules only evaluate into command intents here; see [rule evaluation](rules.md). The `executor`
section of the [evidence reports](evidence.md#evidence-report-files) holds golden and seeded fuzz
identities drawn from named random streams.
