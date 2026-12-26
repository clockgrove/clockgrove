# Approvals

## Approval ledger

`PostgreSqlEffectApprovals` stores one `effect_approvals` row per scoped approval ID. The immutable
binding holds the proposed effect ID, space, requesting and designated principals, argument and
effect hashes, an optional encrypted argument-artifact reference, lifetime and database expiry.
Arguments never go in approval metadata. The default lifetime is 600 seconds. Repeating a request
keeps its expiry; a changed binding conflicts. Expiry uses the database clock after locking the row.

- Only the designated principal may decide or revoke. Approve and deny are final; pending or
  approved requests may be revoked.
- Consumption needs an approved, unexpired, exact binding on a live timeline, and succeeds once.
  `consumeInTransaction` joins it to intent creation.
- Replaying a live approval into a preview write admission returns `preview_credential_denied`
  and records an installation credential audit and preview denial receipt, without consuming the
  approval or invoking the provider. Ordinary preview writes remain blocked.
- Denied, expired, revoked and consumed rows never become approved.
- The base runtime role has read-only access under operator RLS.

A stored approval is not a grant; the trusted caller must authenticate the person. Proofs: `apps/runtime/test/effect-approvals.postgres.test.ts`
and `tests/database/effect-approvals.sql`.

[word-budget]: # (187)

## Atomic approved-effect reservation

`PostgreSqlApprovedEffects` consumes the exact approval and reserves the effect and outbox in one
transaction; a failure rolls back both. A versioned effect hash binds all intent and dispatch
metadata. The argument digest is recomputed from the normalized arguments. Scope, principal,
artifact and expiry must match. `approvedEffectIdempotencyKey` hashes the approval address and is the
ledger key.

An identical retry returns the existing outcome; it never consumes another approval, resets an
outcome or adds a dispatch. Callers
of the in-transaction entry point must propagate every error and roll back; `reserve` does this
itself. Proof: `apps/runtime/test/approved-effects.postgres.test.ts`.

[word-budget]: # (97)
