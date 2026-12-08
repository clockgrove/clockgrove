# Preview comparison

## Intent and hypotheses

The semantic summary uses the successful application’s normalized `WorldChangeset` and
`changesetHash`. It preserves `intentSummary` and the validator’s canonical operation order.
Each `intended` operation identifies its `opId`, action, target kind and normalized subject.
The subject of an environment seed is its field. The `hypothesis` section preserves the
source, assumptions, risks and expected effects, including each effect’s cited operation IDs.
An expectation remains a hypothesis even when a later run supports it.

## First changed decision

The `consequence` section compares the preview run with its unchanged control. The source
reader supplies the two scoped runs from the same immutable fork cut under matching advance
bounds. For each run it supplies recorded routine decisions in simulation-time order, then
actor ID in UTF-16 order, preserving each actor’s decision order at that instant. Kernel
decision drafts include a repeated choice even when it emits no `routine.selected` event.

`changed` gives the first differing actor, decimal simulation time, and control and preview
choices. A choice names the action and its target. A missing decision is `null`. `unchanged`
means the recorded choices agreed throughout the supplied runs. Full traces, scores, ratings
and reference lists can diverge while an actor makes the same choice.

The source reader must authorize both scopes and apply the current and fork-pinned audience
constraints before supplying evidence. If either effective ceiling omits `private_cognition`,
the section returns only `label: consequence` and `status: withheld`, without reading either
trace stream. A reader must distinguish unavailable recordings from a recorded empty run.
