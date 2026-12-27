# Resident rounds

A [pack round](../../world-pack-sdk/docs/resident-rounds.md) runs in play time.
After orders and searches at an instant, residents act in id order. A blocked walk
waits another interval for the named exit. A missed handling step passes without
revealing what stopped it. A completed walk stays complete unless it repeats.

The kernel checks character passage and visitor mobility with the resident's own
body, inventory and sight. A swap tests dropping the offer then picking up the
replacement. Both must pass and fit the same advance budget before either commits.

Only successful transfers produce local perceptions. The private step event
records the next index and deadline, with no target or outcome. Departure removes
the resident’s cursor from that place. If the actor or step is missing when a
stored deadline falls due, a private step clears the deadline.

[word-budget]: # (109)
