# Refusal codes

## Seeding and verification

- `MALFORMED_INPUT`, `MISSING_FIELD`, `UNKNOWN_FIELD`: input shape (`input`, `input.artifact`,
  `input.source`, `input.<extra>`).
- `ENGINE_INCOMPATIBLE`: `artifact.engineCompatibility` excludes the engine version.
- `ARTIFACT_MISMATCH`: `artifact.<field>` differs from the artifact built from `source`.
- Every SDK refusal code, such as `HASH_MISMATCH` at `manifest.archetypes[0].sha256`, with the SDK path.
- `MISSING_BEHAVIOR_POLICY` at `manifest.policies`: seed commands without a behaviour policy.
- `INVALID_COGNITIVE_SEED`: a `clockgrove.scripted-cognition` seed that cannot be applied. Paths under
  `manifest.cognitiveSeeds[<index>]`: the seed itself when the policy has no `utility`; `#<field>` for a
  missing, extra or wrong-typed `schemaVersion` or `entries`; `#<domain path>` (for example
  `#state.scriptedCognition.entries[0].value`) for an entry the domain validator refuses;
  `#entries[<n>]` for a `ref` an earlier seed already seeded; `#entries[<n>].actorId` or
  `.targetObjectId` for an entry naming no usable actor or target.
- `INVALID_SEED_COMMAND` at `manifest.seedCommands[<index>].payload`: the payload is not plain data (for
  example a function) or its `schemaVersion` differs from the seed version. Raised before any kernel call.
- `INVALID_INITIAL_STATE`: the initial state or schedules cannot be built. With a `lifecycle` policy also
  under `manifest.actors[<index>]`: `#lifecycle` (a needs actor without a lifecycle seed),
  `#lifecycle.parentIds` (a parent that is not another declared needs actor) and `#lifecycle.bornAt`
  (after the clock epoch).
- `RESOURCE_CAUSE_INVARIANT`: an accepted scenario driver result breaks a native world invariant. The
  path names the inconsistent state or event and the message names the check. Every accepted transition
  is checked, in full and summarised recording, injected drivers included.
- `SEED_COMMAND_REFUSED` at `manifest.seedCommands[<index>]`: the kernel refused the command.
- `SEED_PROJECTION_MISMATCH` at `manifest.expectedSeedProjectionHash`; the message states both hashes.
- `MALFORMED_BUNDLE` at `bundle`: bundle bytes that are not strictly canonical.
- `UNSUPPORTED_BUNDLE_VERSION` at `bundle.kind` or `bundle.version`.
- `BUNDLE_HASH_MISMATCH` at `bundle.bundleHash`: the recorded hash differs from the recomputed one.
- `BUNDLE_FIELD_MISMATCH` at `bundle.<field>`: the field differs from a fresh re-seeding.

## Private game referee

These codes are `{ refusal: { code, reason } }` answers ([Ask the referee](private-game.md#ask-the-referee)):

- `no-effect`: the referee menu offers nothing for that action here.
- `referee-off`: the action came without a ruling, or the referee is off for this game.
- `referee-budget`: the referee has no budget left for this action.
- `referee-unavailable`: the referee could not decide this action.

## `runScenario`

Input-shape paths are rooted at `input` (`input`, `input.<extra>`, `input.scenario`). Refusals inside the
document are rooted at `scenario` (for example `scenario.steps[2].kind`). The input-shape codes and every
`seedGenesis` refusal (passed through unchanged) keep the meanings above. `MISSING_BEHAVIOR_POLICY` is
raised at `scenario.steps` when the pack has no behaviour policy but a plan has steps. Further codes
([Scenarios](scenarios.md)):

- `UNSUPPORTED_SCENARIO_KIND` at `scenario.kind`; `UNSUPPORTED_SCENARIO_VERSION` at `scenario.schemaVersion`.
- `PACK_MISMATCH` at `scenario.pack`: the pack identity differs from the artifact.
- `UNKNOWN_STEP_KIND` at `...steps[<n>].kind`.
- `UNCATALOGUED_COMMAND` at `...steps[<n>].type` (or `.version`): not in the kernel command catalogue.
- `INVALID_STEP`: a bad key, a non-increasing target time, a bad mode, retry reference or payload, a
  `world.advance` command step, or a `via.capability` that is not `id@version`.
- `INVALID_VARIANT`, `INVALID_EQUIVALENCE`, `INVALID_PERCEPTION`, `INVALID_ASSERTION`: that section is invalid.
- `SCENARIO_BOUND_EXCEEDED`: a step, variant, equivalence, assertion or kernel-chunk bound is exceeded
  ([bounds](scenarios.md#scenario-document)). An out-of-range `maxInputs`/`maxEvents` or data nested
  deeper than 32 is `MALFORMED_INPUT`.

A command step submitted through a capability binding ([Capability steps](scenarios.md#capability-steps))
that the pack refuses is recorded as that step's outcome, `{ status: "refused", code, path, calls: 0,
events: 0 }`, and the run continues. These SDK codes are never `runScenario` refusals:

- `CAPABILITY_NOT_HELD` at `...steps[<n>].via.capability`: the actor does not hold that binding, or the
  pack does not declare the actor.
- `CAPABILITY_COMMAND_UNDECLARED` at `...steps[<n>].type`: the bound capability does not declare the
  command's type and version.

A failing assertion or a non-equivalent variant is recorded in the bundle, never refused. An internal
defect is rethrown, never reported as a refusal. `seedGenesis` flags one with `defect: true`, only on its
`MALFORMED_INPUT` at `input` catch-all, and `runScenario` rethrows it. Never tell a defect from a refusal
by its message.
