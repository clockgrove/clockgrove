# Clockgrove development instructions

Start from the Documentation map and read only the contract for the package or subsystem you touch. For product and runtime authority, read `README.md` and `docs/clockgrove-documentation-index.md`. Resolve conflicts in the index's authority order; never pick the convenient document.

## Documentation map

- `packages/client`: [README](packages/client/README.md), [scene protocol](docs/protocols/scene-protocol.md), [realtime projection](docs/protocols/realtime-projection.md), [release](docs/runbooks/release.md).
- `packages/contracts`: [shared contracts](docs/protocols/shared-contracts.md), [private cognitive events](docs/protocols/cognitive-events.md), [consolidation](docs/protocols/consolidation.md), [compiled skills](docs/protocols/learning.md), [world changesets](docs/protocols/changesets.md), [world graph](docs/protocols/world-graph.md).
- `packages/application`: [capabilities and grants](docs/protocols/capabilities.md), [remote MCP installation](docs/protocols/mcp.md), [decision shadow](docs/protocols/decision-shadow.md), [personal-details](docs/protocols/personal-details.md).
- `packages/domain`: [spatial](packages/domain/docs/spatial.md), [environment](packages/domain/docs/environment.md), [ecology](packages/domain/docs/ecology.md), [wellbeing](packages/domain/docs/wellbeing.md), [utility](packages/domain/docs/utility.md), [lifecycle](packages/domain/docs/lifecycle.md), [rules](packages/domain/docs/rules.md), [components](packages/domain/docs/components.md), [component catalog](packages/domain/docs/component-catalog.md), [component composition](packages/domain/docs/component-composition.md), [surfaces](packages/domain/docs/surfaces.md), [plots](packages/domain/docs/plots.md), [trades](packages/domain/docs/trades.md), [commons](packages/domain/docs/commons.md).
- `packages/kernel`: [random streams](packages/kernel/docs/random-streams.md), [evidence](packages/kernel/docs/evidence.md), [executor](packages/kernel/docs/executor.md), [containment](packages/kernel/docs/containment.md), [carrying](packages/kernel/docs/carrying.md), [together](packages/kernel/docs/together.md), [spatial movement](packages/kernel/docs/spatial-movement.md), [perception](packages/kernel/docs/perception.md), [visitor-senses](packages/kernel/docs/visitor-senses.md), [visitor-families](packages/kernel/docs/visitor-families.md), [commons](packages/kernel/docs/commons.md), [salience](packages/kernel/docs/salience.md), [beliefs](packages/kernel/docs/beliefs.md), [belief-acts](packages/kernel/docs/belief-acts.md), [relationships](packages/kernel/docs/relationships.md), [scheduler](packages/kernel/docs/scheduler.md), [environment](packages/kernel/docs/environment.md), [ecology](packages/kernel/docs/ecology.md), [wellbeing](packages/kernel/docs/wellbeing.md), [utility decisions](packages/kernel/docs/utility-decisions.md), [lifecycle](packages/kernel/docs/lifecycle.md), [rules](packages/kernel/docs/rules.md), [characters](packages/kernel/docs/characters.md), [surfaces](packages/kernel/docs/surfaces.md), [live-rows](packages/kernel/docs/live-world.md).
- `packages/model-gateway`: [model gateway](packages/model-gateway/docs/model-gateway.md).
- `packages/persistence`: [database runbook](docs/runbooks/database.md).
- `packages/simulator`: [genesis](packages/simulator/docs/genesis.md), [verification](packages/simulator/docs/verification.md), [scenarios](packages/simulator/docs/scenarios.md), [incremental execution](packages/simulator/docs/incremental-execution.md), [in-page host](packages/simulator/docs/in-page-host.md), [private games](packages/simulator/docs/private-game.md), [rounds](packages/simulator/docs/rounds.md), [breakage](packages/simulator/docs/breakage.md), [structures](packages/simulator/docs/structures.md), [conformance](packages/simulator/docs/conformance.md), [CLI](packages/simulator/docs/cli.md), [world brief](packages/simulator/docs/world-brief.md), [made worlds](packages/simulator/docs/made-worlds.md), [refusal codes](packages/simulator/docs/refusal-codes.md), [away report](packages/simulator/docs/away-report.md).
- `packages/create-clockgrove`: [README](packages/create-clockgrove/README.md), [scaffolding](packages/create-clockgrove/docs/scaffolding.md).
- `packages/world-toolchain`: [README](packages/world-toolchain/README.md), [distribution](packages/world-toolchain/docs/distribution.md).
- `packages/testkit`: [fixture soak qualification](packages/testkit/docs/soak.md).
- `packages/world-pack-sdk`: [source and compatibility](packages/world-pack-sdk/docs/source-and-compatibility.md), [ecology envelopes](packages/world-pack-sdk/docs/ecology-envelopes.md), [visitor policy](packages/world-pack-sdk/docs/visitors.md), [plain facts](packages/world-pack-sdk/docs/facts.md), [game-subjects](packages/world-pack-sdk/docs/game-subjects.md), [collections](packages/world-pack-sdk/docs/collections.md), [migrations](packages/world-pack-sdk/docs/migrations.md), [hashing and output](packages/world-pack-sdk/docs/hashing-and-output.md), [refusal codes](packages/world-pack-sdk/docs/refusal-codes.md), [fixtures](packages/world-pack-sdk/docs/fixtures.md), [decision points](packages/world-pack-sdk/docs/decision-points.md), [world generators](packages/world-pack-sdk/docs/world-generators.md).
- `apps/runtime`: [README](apps/runtime/README.md), [runtime runbook](docs/runbooks/runtime.md), [private games](docs/protocols/private-games.md), [kept worlds](docs/protocols/kept-worlds.md), [runtime world commands](docs/protocols/runtime-world-commands.md), [sensitive text](docs/protocols/sensitive-text.md), [world observation](docs/protocols/living-yard-observation.md), [gazette](docs/protocols/gazette.md), [journal and replay](docs/runbooks/journal-replay.md), [infrastructure](docs/runbooks/infrastructure.md), [rules on a live world](docs/protocols/rules.md).
- `apps/media-desk`: [desk](apps/media-desk/docs/media-desk.md), [world side](docs/protocols/media-desk.md), [deploy](docs/runbooks/media-desk-deploy.md).
- Conversations and runs: [conversations](docs/protocols/conversations.md), [turn fibers](docs/protocols/conversation-fibers.md), [runs](docs/protocols/runs.md), [context assembly](docs/protocols/context-assembly.md), [channels](docs/protocols/channels.md).
- Game targets: [engine-neutral contract](docs/protocols/game-target.md), [web template](templates/game-target/README.md).
- World inputs: [world inputs and asset ids](docs/protocols/world-presentation.md).
- Worlds, time, games: [six ideas](docs/world-and-play.md), [timelines](docs/protocols/timelines.md).
- Usage: [usage events](docs/protocols/usage.md).
- Source ingestion: [context ingestion](docs/protocols/context-ingestion.md), [captured observations](docs/protocols/captured-observations.md).

## Documentation conventions

- A new or extended subsystem contract goes in `packages/<package>/docs/<subsystem>.md`, not the package README.
- Link a new subsystem document from the package README's `Subsystem contracts` list and the Documentation map.
- Package READMEs are short human overviews of at most about 150 lines. They change only for user-facing usage.
- Cross-package protocol contracts live under `docs/protocols/`.

## Product and capability boundaries

- Only the deterministic simulation and typed application paths mutate canonical physical state. Models and tools reason and propose; they are never world-truth authority.
- PostgreSQL is canonical durable world history. Runtime actors, queues, caches, indexes, client state and provider sessions are recoverable execution or projection state.
- Provider SDK types stay behind project-owned adapters and composition roots. Durable contracts stay provider-neutral.
- `clockgrove/pendulum` is an external development tool. It may operate this repository but is never a product or runtime dependency.
- Agent skills live in `.agents/skills/<name>/`; `.claude/skills/<name>` is a symlink to each. Where a skill and a repository doc differ, the doc wins.
- Copilot Memory and agent-session history are derived context. Rebuild consequential state from the repository and GitHub.
- Keep the clean-room and publication boundary in `CONTRIBUTING.md`: no private source, credentials, unpublished operational history or unrelated proprietary artifacts.

## Dependencies

- **Use an existing SDK or library before writing your own.** For a protocol, file format, codec or provider API, look first for the official SDK, then a maintained library with a compatible licence.
- **Write it yourself only when nothing fits:** no library exists, its licence does not fit, it brings an unwanted install script or native binary, or the output must be byte-for-byte deterministic. Record the exception as an ADR in `docs/adr/`: what you looked at and why it didn't fit.
- **Name the choice in the pull request:** the SDK or library, or the recorded exception. Reviewers treat unrecorded hand-written protocol, format or codec code as a finding.

## Delivery record

- GitHub Issues, sub-issues, pull requests, checks and merges are the delivery record. Agent-session memory is not.
- Set the native issue type: `Feature` for product capabilities, Objectives included; `Task` for Work Items, maintenance, investigation and qualification; `Bug` for standalone defects. A corrective Work Item stays `Task`; file its defect as a separate `Bug` when needed.
- An Objective is a role, not a type. The `pendulum:objective` label marks new product work from a wave plan, for Pendulum to compile into Work Items. Leftover wave gaps, regressions, maintenance, plan amendments, re-qualification and cleanup are plain `Bug`, `Task` or `Feature` issues, done directly.
- Labels mark area, priority or Pendulum role, never classification. Add no `bug`, `enhancement`, `feature` or `task` labels. Keep the `pendulum:objective` and `pendulum:work-item` role labels.
- Issue forms set top-level `type`. CLI and API authors file with Pendulum's `pendulum file-issue` (the `pendulum-file` skill), which requires and verifies a type and one priority.
- Every open issue has exactly one priority: `P0` for urgent security or data loss, duplicate effects or stranded work; `P1` for current critical-path work or incorrect behavior with a workaround; `P2` for minor, optional or deferred work. Work Items inherit their Objective's priority. Verify it after creation; keep an existing one unless evidence supports a change. Priority changes no queue order or dependency.
- Never edit a package's `version`; the [release run](docs/runbooks/release.md) sets it. Tests read versions from manifests.
- Pendulum's one workflow is `.github/workflows/pendulum.yml`. Add no other tool-orchestration workflow, vendored tool code or tool secret.

## Validation and completion

- Commands, tools, workspace rules and runtime composition: [`docs/runbooks/development.md`](docs/runbooks/development.md). Read it before adding a package, check or dependency.
- Tests follow [`docs/runbooks/testing.md`](docs/runbooks/testing.md). Unit tests are scaffolding, deleted before handoff, except in the `unitTestAreas` directories of `scripts/test-budget.json`. Keep one integration test per claim, the goldens and the database attack suite. `pnpm check` enforces the test budget.
- Browser qualification is confined to `scripts/browser-host/` and `tests/browser-host/` for the in-page host (#1013), nightly on main. The game-target replay exception remains (`templates/game-target/`, #1015, decision comment:7668848177). Elsewhere, `pnpm check` refuses Playwright, `@vitest/browser` and browser launches.
- Answer the six questions of [`docs/runbooks/design-checklist.md`](docs/runbooks/design-checklist.md) in a design note before writing code. Answer them again at handoff with `file:line` evidence.
- **Pre-release means no backward compatibility** (owner decision, 2026-12-01). Schemas, contracts and file formats change in place, and the same change updates every caller. Add no migration history, upcasters, backfills, version shims, deprecation paths or tests that old data still loads. Exceptions include world-pack migrations for pack authors and [database upgrades](docs/runbooks/database.md#schema-upgrades) (2026-12-20). Pair baseline changes with data-preserving forward SQL. Only `staging` and disposable environments may recreate databases.
- **Clockgrove is a library, not an app.** It proves itself through its contracts, its SDK, the plain-text client (`pnpm text-client`) and the protocol conformance suite (`packages/client/conformance`). Clients with a user interface live downstream; nothing here depends on, names or links to them.
- **Every operation needs a reason to exist now.** A slow test, check or job must protect a current claim; see "A slow test must earn its time" in the testing runbook. Delete one-time work (a spike, a comparison) in the pull request that records its result.
- A new test declares its tier, seconds and claim in `// test-` header lines (testing runbook). Before pushing, run only the tests and package checks your change touches, not `pnpm check`, `verify:docs` or `test:runtime`: Pendulum and CI run those. Tier 1 runs after merges, tier 2 nightly. A red tier 1 or tier 2 run is fixed as its own P0 issue.
- Run `pnpm format` before finishing. It applies Biome's formatting and safe fixes; `pnpm check` only verifies.
- Build only the current wave's scope. Never implement later-wave behavior to make earlier waves look complete.
- Waves, checkpoints and qualification follow the [incremental-delivery ADR](docs/adr/clockgrove-adr-incremental-wave-delivery-and-evidence.md). Closed child issues are not Objective evidence: verify the capability against the wave contracts.
- Compare immutable artifacts, deterministic replay and literal citations exactly. Compare other outcomes through declared semantic invariants; timestamps and host paths are not correctness requirements.
- Keep implemented, integrated, locally accepted and fully qualified evidence distinct in GitHub. A checkpoint is not a release.
- A change adds no entry to a file that unrelated changes also add to when the item can carry it itself. A list that must exist is sorted and checked against what it lists.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

[word-budget]: # (1505)
