# ADR: Local product evaluation identities

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Wave 8  
**Scope:** disposable local showcase access

---

## Context

Product evaluation needs authoring and guide changes in the local showcase. Existing owner and
player credentials deliberately lack these powers. The owner approved separate local identities
in [issue #965](https://github.com/clockgrove/clockgrove/issues/965), recorded by
kirkmarple-clockgrove on December 13, 2026 at 18:02 UTC. The same owner extended the local roles at 20:11 UTC that day,
requiring role separation and no evaluation-only runtime admission.

## Decision

Only the reference pack's local `showcase` scenario provisions three additional identities through
`apps/runtime/local/hosted-fixture.ts`. The author holds `runtime:world-author`, with `public_scene` for preview base snapshots and
`private_cognition` for [preview fork manifests](../protocols/timelines.md#forking). It has no `runtime:world-inspect`
grant and cannot read private documents.
The guide holds `runtime:actor-govern` and `runtime:world-inspect`, with `private_cognition`,
for reading and changing the same documents. The counterfactual-Why journey alone uses
`principal-product-investigator`, with `runtime:world-author` and `runtime:world-inspect`,
and the `private_cognition` and `operator_evidence` ceilings. It has no `runtime:actor-govern`.
Each identity has one membership in the
showcase world, timeline and first space. They use the local test issuer and the existing session
expiry and disappear with the disposable database. Existing owner and player authority stays
unchanged. Hosted provisioning, deployment and release configuration gain no identity or grant,
and no runtime endpoint changes grants.

## Consequences

The ready line includes separate author, guide and investigator credentials for this scenario only.
The runtime journey proves author refusal of private document reads, guide refusal of preview,
investigator refusal of document changes and access outside its assigned space, positive author
preview and guide document read/change admission, and exact memberships. The product's own routes
and grant checks remain unchanged. This access prerequisite does not claim that the complete
product journey harness has been delivered.
