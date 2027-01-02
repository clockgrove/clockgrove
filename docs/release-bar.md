# Clockgrove 1.0 release bar

Release only when every row has passing evidence for the candidate revision. Link the results in the release PR. A test link identifies what to run. An open issue identifies missing proof and blocks release until its acceptance passes.

| What must be true | Proof |
| --- | --- |
| Guests keep a public identity within a world. Friends returning to a private world keep separate plots and reach morning together. | [Guest visits](../apps/runtime/test/world-guest-identity.journey.postgres.test.ts) and [shared clock](../apps/runtime/test/shared-play-clock-wickerfold.journey.postgres.test.ts) |
| Private games restart with friends’ consent. The developer’s world mode governs commands, Talk and model calls. | [Private lifecycle](../apps/runtime/test/private-only-lifecycle.journey.postgres.test.ts) and [world modes](../apps/runtime/test/world-modes.journey.postgres.test.ts) |
| In a shared town visitors can filter speech and bar entry. Owners can review reports and enforce moderation decisions. | [Shared safety](../apps/runtime/test/shared-safety.journey.postgres.test.ts) and [visitor moderation](../apps/runtime/test/visitor-moderation.journey.postgres.test.ts) |
| Players get pictures and can keep playing in words under overload. Residents remember sounds after replay without learning identities they never perceived. | [Pictures](../apps/runtime/test/world-media.journey.postgres.test.ts) and [sound recall](../apps/runtime/test/recalled-sounds.journey.postgres.test.ts) |
| A spent budget stops model calls before dispatch. Each completed step produces one usage event. | [Admission](../apps/runtime/test/usage-admission.journey.postgres.test.ts) and [metering](../apps/runtime/test/usage.journey.postgres.test.ts) |
| Duplicate queue delivery preserves the same food decay and conservation results as the golden simulation. | Run [native parity](../apps/runtime/test/native-parity.long-run.test.ts) for `fixture/reference/food-decay-and-conservation` |
| Players can export their data. Deleting one player cuts access and removes their data while the world continues. | [Export #3575](https://github.com/clockgrove/clockgrove/issues/3575) and [deletion #3569](https://github.com/clockgrove/clockgrove/issues/3569) against the same inventory |
| An operator can restore a lost deployment from scheduled encrypted backups of PostgreSQL and referenced files, checking isolation and integrity before reopening. | [Restore into an empty environment #3570](https://github.com/clockgrove/clockgrove/issues/3570) |
| The deployed world handles concurrent play and passes qualification with measured capacity and latency for a busy place and the wider world. | [Staging load and qualification #3573](https://github.com/clockgrove/clockgrove/issues/3573) |
| Database isolation withstands the attack suite. An independent review covers the deployed engine and release chain. | `pnpm test:db` and [security review #3574](https://github.com/clockgrove/clockgrove/issues/3574) |
| Operators see play volume, failures, latency and spend in exported telemetry and receive actionable alerts. | Staging drill below |
| A new developer can follow the published instructions to start and play a world. Documentation links and ADR metadata validate. | Follow the [quick start](../README.md) in a clean environment through the first turn. Run `pnpm run verify:docs`. |
| Provenance and dependency licenses pass review. A maintainer can publish all packages at 1.0.0 from one revision and select subsequent versions consistently. | `pnpm repo:provenance`, `pnpm verify:supply-chain` and [release rehearsal #3571](https://github.com/clockgrove/clockgrove/issues/3571) |

## Alert drill

The owner manually loads the [six alert rules](../ops/grafana/alerts.yml) using the [runtime runbook](runbooks/runtime.md). They cover budget, cost, missing cost data, fallback use, failed play and slow play. **Still required for 1.0** is verified notification delivery for budget, failed play and slow play. Record the deployment’s thresholds and contact route. On staging, compare known successful, failed and delayed acts with exported counts and timings. Cross each threshold under controlled conditions, then recover. Attach the matching telemetry and firing and recovery notifications received by the operator.
