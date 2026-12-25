# Pure kernel

`@clockgrove/kernel` is the deterministic, side-effect-free part of the world simulation. It binds
registered commands, events, reducers, preconditions and invariants into an executor, with the
pure subsystems on it. It reads no clock, entropy or environment, and returns refusals
instead of throwing.

[word-budget]: # (44)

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

[word-budget]: # (76)

## Subsystem contracts

Each subsystem's contract is a file in [docs](docs/), named by subject. Compiled skill policies, which
need no model call, are in [learning](../../docs/protocols/learning.md).

[word-budget]: # (25)
