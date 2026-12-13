# Family routines fixture

A parent starts at `[2000, 0]` and its young child at `[0, 0]`, beyond the pack's
500-unit parent distance. A second parent and young child share `[0, 0]` in a separate
household. Their shared refuge is at `[1000, 0]`, provides full rain protection, and
has no cover radius. The pack declares all six routine kinds and separate named
choice and timing streams.

`family-distance` advances the separated family's seeded state in dry weather and
asserts both actors select `return-den` and arrive at the shared refuge.
`family-rain` sets rain to 9000. Its rule normalizes that rain to 8000, above the
declared 7000 hazard threshold. It also asserts the second, colocated family selects
`return-den` and arrives, independently proving rain safety without separation.
Each plan advances only 1001 milliseconds and asserts exact replay. Neither plan
requires branch authoring commands.

The resources originate from the existing simulator section-hall fixture builder.
Resource digests use the world-pack SDK codec and SHA-256; the seed projection hash
comes from `previewSeedProjection`. Goldens use the repository regeneration command
on committed, clean source. The existing small-pack conformance path runs these plans
in Node, workerd, and the CLI.

Design checklist: existing scenario commands and kernel schedules retain authority;
the fixture adds no runtime storage or queues; lifecycle parent IDs and routine actor
IDs provide attribution; it adds no production hot-path operation; literal action,
position, rain, and replay assertions are independent of generated goldens; distances,
rain thresholds, and the short horizon are explicit fixture choices proving reunion
and exposure independently within the existing small-pack budget.
