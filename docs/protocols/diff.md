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

## Same-cut controls

Verify both stored manifest hashes against their addressed branches. Distinct forks of the
same parent have different destination IDs, fork request IDs, branch state hashes and branch
queue hashes. Compare their parent-facing manifests, including membership, per-partition
heads, cognition, policies, schedules and random state. An older snapshot can carry a read
seed. Verify its recorded queue under its original branch address and again under the parent
address before comparing it. A later live fork can serve as control only if its entire
parent cut still agrees.

For one recorded advance, match the Why record to its receipt, world, space and fork. Both
advances must have completed through the requested simulation time. Return `unavailable`
for an incomplete window or unavailable evidence. A ready application must retain the
same normalized changeset, ordered commands and committed operation receipts before its
operations can be reported as applied. An applying or failed application keeps its status.
