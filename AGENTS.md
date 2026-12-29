# Clockgrove development instructions

Start from the Documentation map and read only the contract for the package or subsystem you touch. For product and runtime authority, read `README.md` and `docs/clockgrove-documentation-index.md`. Resolve conflicts in the index's authority order; never pick the convenient document.

[word-budget]: # (42)

## Documentation map

- A package's own contracts are the files in `packages/<package>/docs/`, one per subsystem: pick by file name and first lines. The lines below name documents kept elsewhere.
- `packages/client`: [README](packages/client/README.md), [scene protocol](docs/protocols/scene-protocol.md), [realtime projection](docs/protocols/realtime-projection.md), [release](docs/runbooks/release.md).
- `packages/contracts`: [shared contracts](docs/protocols/shared-contracts.md), [private cognitive events](docs/protocols/cognitive-events.md), [consolidation](docs/protocols/consolidation.md), [compiled skills](docs/protocols/learning.md), [world changesets](docs/protocols/changesets.md), [world graph](docs/protocols/world-graph.md).
- `packages/application`: [capabilities and grants](docs/protocols/capabilities.md), [remote MCP installation](docs/protocols/mcp.md), [decision shadow](docs/protocols/decision-shadow.md), [personal-details](docs/protocols/personal-details.md).
- `packages/persistence`: [database runbook](docs/runbooks/database.md).
- `apps/runtime`: [README](apps/runtime/README.md), [runtime runbook](docs/runbooks/runtime.md), [private games](docs/protocols/private-games.md), [kept worlds](docs/protocols/kept-worlds.md), [places](docs/protocols/places.md), [runtime world commands](docs/protocols/runtime-world-commands.md), [sensitive text](docs/protocols/sensitive-text.md), [world observation](docs/protocols/living-yard-observation.md), [gazette](docs/protocols/gazette.md), [journal and replay](docs/runbooks/journal-replay.md), [infrastructure](docs/runbooks/infrastructure.md), [rules on live worlds](docs/protocols/rules.md).
- `apps/media-factory`: [world media](docs/protocols/player-media.md), [player files](docs/runbooks/player-media.md).
- Conversations and runs: [conversations](docs/protocols/conversations.md), [turn fibers](docs/protocols/conversation-fibers.md), [runs](docs/protocols/runs.md), [context assembly](docs/protocols/context-assembly.md), [channels](docs/protocols/channels.md).
- Game targets: [engine-neutral contract](docs/protocols/game-target.md), [web template](templates/game-target/README.md).
- World inputs: [world inputs and asset ids](docs/protocols/world-presentation.md).
- Worlds, time, games: [six ideas](docs/world-and-play.md), [timelines](docs/protocols/timelines.md).
- Usage: [usage events](docs/protocols/usage.md).
- Source ingestion: [context ingestion](docs/protocols/context-ingestion.md), [captured observations](docs/protocols/captured-observations.md).

[word-budget]: # (142)

## Documentation conventions

- A new or extended subsystem contract goes in `packages/<package>/docs/<subsystem>.md`, not the package README.
- A new subsystem document is listed nowhere else; its first lines say what it covers.
- Package READMEs are short human overviews of at most about 150 lines. They change only for user-facing usage.
- Cross-package protocol contracts live under `docs/protocols/`.
- Keep docs short: cut what is no longer true, and don't repeat what the code already says.

[word-budget]: # (59)

## Product and capability boundaries

- Only the deterministic simulation and typed application paths mutate canonical physical state. Models and tools reason and propose; they are never world-truth authority.
- PostgreSQL is canonical durable world history. Runtime actors, queues, caches, indexes, client state and provider sessions are recoverable execution or projection state.
- Provider SDK types stay behind project-owned adapters and composition roots. Durable contracts stay provider-neutral.
- `clockgrove/pendulum` is an external development tool. It may operate this repository but is never a product or runtime dependency.
- Agent skills live in `.agents/skills/<name>/`; `.claude/skills/<name>` is a symlink to each. Where a skill and a repository doc differ, the doc wins.
- Copilot Memory and agent-session history are derived context. Rebuild consequential state from the repository and GitHub.
- Keep the clean-room and publication boundary in `CONTRIBUTING.md`: no private source, credentials, unpublished operational history or unrelated proprietary artifacts.

[word-budget]: # (147)

## Dependencies

- **Use an existing SDK or library before writing your own.** For a protocol, file format, codec or provider API, look first for the official SDK, then a maintained library with a compatible licence.
- **Write it yourself only when nothing fits:** no library exists, its licence does not fit, it brings an unwanted install script or native binary, or the output must be byte-for-byte deterministic. Record the exception as an ADR in `docs/adr/`: what you looked at and why it didn't fit.
- **Name the choice in the pull request:** the SDK or library, or the recorded exception. Reviewers treat unrecorded hand-written protocol, format or codec code as a finding.

[word-budget]: # (113)

## Delivery record

- GitHub Issues, sub-issues, pull requests, checks and merges are the delivery record. Agent-session memory is not.
- Set the native issue type: `Feature` for product capabilities, Objectives included; `Task` for Work Items, maintenance, investigation and qualification; `Bug` for standalone defects. A corrective Work Item stays `Task`; file its defect as a separate `Bug` when needed.
- An Objective is a role, not a type. The `pendulum:objective` label marks new product work from a wave plan, for Pendulum to compile into Work Items. Leftover wave gaps, regressions, maintenance, plan amendments, re-qualification and cleanup are plain `Bug`, `Task` or `Feature` issues, done directly.
- Labels mark area, priority or Pendulum role, never classification. Add no `bug`, `enhancement`, `feature` or `task` labels. Keep the `pendulum:objective` and `pendulum:work-item` role labels.
- Issue forms set top-level `type`. CLI and API authors file with Pendulum's `pendulum file-issue` (the `pendulum-file` skill), which requires and verifies a type and one priority.
- Every open issue has exactly one priority: `P0` for urgent security or data loss, duplicate effects or stranded work; `P1` for current critical-path work or incorrect behavior with a workaround; `P2` for minor, optional or deferred work. Work Items inherit their Objective's priority. Verify it after creation; keep an existing one unless evidence supports a change. Priority changes no queue order or dependency.
- Never edit a package's `version`; the [release run](docs/runbooks/release.md) sets it. Tests read versions from manifests.
- Pendulum's one workflow is `.github/workflows/pendulum.yml`. Add no other tool-orchestration workflow, vendored tool code or tool secret.

[word-budget]: # (254)

## Validation and completion

- Commands, tools, workspace rules and runtime composition: [`docs/runbooks/development.md`](docs/runbooks/development.md). Read it before adding a package, check or dependency.
- Tests follow [`docs/runbooks/testing.md`](docs/runbooks/testing.md). Unit tests are scaffolding, deleted before handoff, except in the `unitTestAreas` directories of `scripts/test-budget.json`. Keep one integration test per claim, the goldens and the database attack suite. `pnpm check` enforces the test budget.
- Browser qualification is confined to `scripts/browser-host/` and `tests/browser-host/` for the in-page host (#1013), nightly on main. The game-target replay exception remains (`templates/game-target/`, #1015, decision comment:7668848177). Elsewhere, `pnpm check` refuses Playwright, `@vitest/browser` and browser launches.
- Answer the six questions of [`docs/runbooks/design-checklist.md`](docs/runbooks/design-checklist.md) in a design note before writing code. Answer them again at handoff with `file:line` evidence.
- **Pre-release means no backward compatibility** (owner decision, 2026-12-01). Schemas, contracts and file formats change in place, and the same change updates every caller. Add no migration history, upcasters, backfills, version shims, deprecation paths or tests that old data still loads. Exceptions include world-pack migrations for pack authors and [database upgrades](docs/runbooks/database.md#schema-upgrades) (2026-12-20). Pair baseline changes with data-preserving forward SQL. Only `staging` and disposable environments may recreate databases.
- **Clockgrove is a library, not an app.** It proves itself through its contracts, its SDK, the plain-text client (`pnpm text-client`) and the protocol conformance suite (`packages/client/conformance`). Clients with a user interface live downstream; nothing here depends on, names or links to them.
- **Every operation needs a reason to exist now.** A slow test, check or job must protect a current claim; see "A slow test must earn its time" in the testing runbook. Delete one-time work (a spike, a comparison) in the pull request that records its result.
- A new test declares its tier, seconds and claim in `// test-` header lines (testing runbook). Run touched tests and package checks only. Leave `pnpm check`, `verify:docs` and `test:runtime` to Pendulum and CI. PRs and merge groups run tier 0 and edited tier 1 files by name. Qualification runs all tiers nightly. Tier 1 failures get a P0 without holding merges. Cave deploys require green manual tier 1 on the pinned commit.
- For a Pendulum red fix, assign each listed `tier1-repair` Bug to a separate implementer in parallel. Integrate one commit per cause and report each Bug's proof in the PR.
- When player or resident behaviour changes, search tier 1 claims (`test-claim` and `test-tiers.json`) and update journeys asserting the old behaviour so the PR runs them.
- Run `pnpm format` before finishing. It applies Biome's formatting and safe fixes; `pnpm check` only verifies.
- Build only the current wave's scope. Never implement later-wave behavior to make earlier waves look complete.
- Waves, checkpoints and qualification follow the [incremental-delivery ADR](docs/adr/clockgrove-adr-incremental-wave-delivery-and-evidence.md). Closed child issues are not Objective evidence: verify the capability against the wave contracts.
- Compare immutable artifacts, deterministic replay and literal citations exactly. Compare other outcomes through declared semantic invariants; timestamps and host paths are not correctness requirements.
- Keep implemented, integrated, locally accepted and fully qualified evidence distinct in GitHub. A checkpoint is not a release.
- A change adds no entry to a file that unrelated changes also add to when the item can carry it itself. A list that must exist is sorted and checked against what it lists.

[word-budget]: # (472)

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

[word-budget]: # (276)
