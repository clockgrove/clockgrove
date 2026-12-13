# Family routines fixture

A parent and its young child start together at `[0, 0]`. Their shared refuge is at
`[1000, 0]`, provides full rain protection, and has no cover radius. The pack declares
all six routine kinds and separate named choice and timing streams.

`family-distance` relocates the parent to the food holder at `[2000, 0]`, beyond the
pack's 500-unit parent distance. `family-rain` leaves the family together and sets
rain to 9000. Its rule normalizes that rain to 8000, above the declared 7000 hazard
threshold. Each plan advances only 1001 milliseconds and asserts both actors select
`return-den`, arrive at the shared refuge, and replay exactly. Separation therefore
runs dry, while rain runs without parent separation.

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
