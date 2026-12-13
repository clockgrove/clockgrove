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
kirkmarple-clockgrove on December 13, 2026 at 18:02 UTC.

## Decision

Only the reference pack's local `showcase` scenario provisions two additional identities through
`apps/runtime/local/hosted-fixture.ts`. The author holds `runtime:world-author`, with `public_scene` for preview base snapshots and
`private_cognition` for [preview fork manifests](../protocols/timelines.md#forking). It has no `runtime:world-inspect`
grant and cannot read private documents.
The guide holds `runtime:actor-govern` and `private_cognition`. Each has one membership in the
showcase world, timeline and first space. They use the local test issuer and the existing session
expiry and disappear with the disposable database. Existing owner and player authority stays
unchanged. Hosted provisioning, deployment and release configuration gain no identity or grant,
and no runtime endpoint changes grants.

## Consequences

The ready line includes separate author and guide credentials for this scenario only. The runtime
journey proves author refusal of private document reads, guide refusal of preview, positive preview
and document-change admission, exact memberships and exclusion outside the assigned space.
The approved guide grant permits document changes; the existing private document read contract
still requires `runtime:world-inspect`, which this identity does not hold. This decision does not
broaden that contract or claim that the complete product journey harness has been delivered.
