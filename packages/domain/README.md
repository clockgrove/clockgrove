# Domain seams

Provider-neutral domain vocabulary. It performs no I/O and owns no simulation, scheduling, route
search, persistence, rendering or process execution.

## Subsystem contracts

- [Spatial](docs/spatial.md): frames, regions, anchors and movement records.
- [Environment](docs/environment.md): environment policy and state.
- [Ecology](docs/ecology.md): ecology policy and state.
- [Plots](docs/plots.md): owned plots and grants.
- [Trades](docs/trades.md): actors trading goods.
- [Wellbeing](docs/wellbeing.md): wellbeing policy and state.
- [Utility](docs/utility.md): utility policy and scripted cognition.
- [Lifecycle](docs/lifecycle.md): lifecycle policy and state.
- [Rules](docs/rules.md): rule primitives.
- [World changesets](../../docs/protocols/changesets.md): the changeset validator (cross-package protocol).
- [Components](docs/components.md): components and the physical world adapter.
- [Component catalog](docs/component-catalog.md): the bounded component catalog.
- [Component composition](docs/component-composition.md): versioned components and pinned composition.
- [Surfaces](docs/surfaces.md): surface zones, channels, bands, marks and carried matter.
- [Commons](docs/commons.md): visitor commons state, facts and `applyCommonsFact`.
