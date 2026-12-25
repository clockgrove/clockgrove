# Pure kernel

`@clockgrove/kernel` is the deterministic, side-effect-free part of the world simulation. It binds
registered commands, events, reducers, preconditions and invariants into an executor, with the
pure subsystems on it. It reads no clock, entropy or environment, and returns refusals
instead of throwing.

## Usage

Import from `@clockgrove/kernel` (`src/index.ts`):

| Function | Purpose |
| --- | --- |
| `createKernel` | Builds an executor from its registries. |
| `executeWorldKernel` | The production world kernel. |
| `catchUpSchedules` | Offline scheduler and aggregation engine. |
| `resolveAudience` | Resolves who perceives an event. |
| `evaluateRules` | Turns a transition into typed command intents. |
| `initializeNamedRandomStreams` and siblings | Initialize, draw, serialize and restore random state. |

## Subsystem contracts

- [Named random streams](docs/random-streams.md): seeded, serializable random state.
- [Component evidence](docs/evidence.md): component fixtures and evidence report files.
- [Executor, reducers and invariants](docs/executor.md): registries, revision policy, refusal codes.
- [Containment and resource conservation](docs/containment.md): objects, containers, resource totals.
- [Carrying](docs/carrying.md) and [together](docs/together.md): bodies, loads, ways and help.
- [Spatial frames and movement](docs/spatial-movement.md): regions, routing, portals, movement.
- [Perception and audiences](docs/perception.md): audience resolution for events.
- [Visitor senses](docs/visitor-senses.md): darkness, discovery and standing sounds.
- [Families of visitor act](docs/visitor-families.md): a file for each kind of act.
- [Commons](docs/commons.md): building, making, votes.
- [Salience](docs/salience.md): model-scored episodes.
- [Belief update policy](docs/beliefs.md): beliefs learned from episodes.
- [Belief acts](docs/belief-acts.md): seeking, taking, putting.
- [Compiled skill policies](../../docs/protocols/learning.md): governed skills without a model call.
- [Relationship update policy](docs/relationships.md): one-way relationships revised from perception.
- [Scheduler and offline aggregation](docs/scheduler.md): bounded catch-up of schedules.
- [Environment](docs/environment.md): day/night, weather and exposure.
- [Resources and growth](docs/ecology.md): food, water, spoilage, plant growth, world processes.
- [Needs, comfort and health](docs/wellbeing.md): wellbeing systems and scheduled decisions.
- [Utility decisions](docs/utility-decisions.md): scored decisions and movement choice.
- [Lifecycle](docs/lifecycle.md): reproduction, aging and death.
- [Characters' own acts](docs/characters.md): rules on what they perceive, exchanges.
- [Rule evaluation](docs/rules.md): rule firing, cooldowns and intents.
- [Graded surface state](docs/surfaces.md): surface marks, closed-form healing and repair.
- [Live rows](docs/live-world.md): rows and running fingerprint.

[word-budget]: # (335)
