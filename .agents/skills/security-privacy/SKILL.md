---
name: security-privacy
description: Threat model and privacy rules for Clockgrove. Use when designing or reviewing authentication, authorization grants, tenancy, world membership and personas, projection privacy, RLS and database roles, secrets, MCP and tool effects, moderation, logging, pack import, billing boundaries, or any change where identity, data or actions could cross a scope.
---

# Security and privacy

Authority and privacy are explicit wherever Clockgrove makes world truth explicit.

## Read first

These win over this page.

- `docs/protocols/shared-contracts.md`: execution-context trust boundary, privacy categories, attribution.
- `docs/protocols/capabilities.md` and `docs/protocols/mcp.md`: grants, budgets, revocation, effect approval.
- `docs/runbooks/database.md`: roles and transaction-local runtime authorization.
- `docs/protocols/realtime-projection.md`, "Audience and privacy".
- `docs/adr/clockgrove-adr-management-plane-world-runtime-plane-and-shared-wallet.md` and `docs/adr/clockgrove-adr-world-personas-and-object-mobility-policy.md`.
- `docs/runbooks/design-checklist.md`: questions 1 (authority) and 3 (attribution).
- `SECURITY.md` for reporting.

## Trust boundaries

Untrusted until verified: client fields, provider profile claims beyond the verified mapping, model output, MCP and tool input and output, queue and webhook payloads, pack and asset imports, user-authored rules, external URLs, and any ID from another scope. Schema-valid is not authority-valid: `decodeExecutionContext` creates no authority. Only trusted composition mints a `TrustedExecutionContext`, and narrowing only removes grants.

## Identity layers

`Principal -> WorldMembership -> WorldPersona -> Presence`, with external identity and workspace membership separate. A provider session does not imply world access; workspace admin does not imply world membership; presence does not imply membership. Resolve identity server-side.

## Rules

- **Authorize at the owner.** Management authorizes workspace, provisioning and billing. Runtime authorizes world entry, commands, object use, cognition access and scene evidence. Models and tools never grant themselves authority.
- **Narrowest grant.** A new power gets its own grant (`runtime:world-clock` apart from `runtime:world-command`).
- **Scope every query.** Carry and check tenant, world and timeline with branded IDs, scope-requiring repository methods, constraints and RLS. Never load by global ID and check the tenant later.
- **Privacy before delivery.** Five categories: `public_scene`, `private_cognition`, `conversation`, `credential`, `operator_evidence`. A ceiling is a set, narrowed by inclusion. Only `public_scene` enters shared projection. On revocation, purge client state before the next render.
- **Cognition is private.** Memories, beliefs and relationships stay out of other players' views, generic projections, other actors' context and public Why. Operator detail needs an explicit grant.
- **Effects are capabilities.** An effectful tool needs a declared capability, scope, input validation, approval policy, stable operation ID, timeout and retry policy, unknown-outcome reconciliation, provenance and budget. A denial cannot be bypassed through a more generic tool.
- **Secrets stay out** of Git, journals, prompts, client bundles, logs, evidence and pack artifacts. Credentials are environment references resolved by adapters, least privilege per plane.
- **Money is Management-only.** Runtime never stores card details, provider customer or subscription IDs, invoices, tax, refund or dispute state. It consumes entitlement mode, epoch and a bounded lease.
- **Moderation is an audited authority path**, not a superuser shortcut. A removed or suspended user loses mutation authority promptly, open sockets included.
- **Rate limits protect availability**; they never replace authorization.
- **Packs are validated before install**: schema, references, compatibility, hashes, asset ids, bounded rules; no untrusted code.
- **Logs minimize payloads.** Keep operational telemetry, canonical evidence, protected cognitive evidence and accounting evidence apart. Sampling never erases audit evidence.

## Threat questions

What can the caller forge or guess? Which trusted facts are client- or model-supplied? What is the smallest grant? Can deny versus not-found, timing or errors reveal hidden objects or membership? What survives revocation: sockets, leases, claims? What private data reaches prompts, tools or logs? What happens after a provider token leaks?

## Proving it

The database attack suite (`tests/database/`) proves authorization and isolation; extend it rather than adding a harness. Each security claim gets one integration test through the real path with foreign IDs, forged fields or revoked membership (`docs/runbooks/testing.md`).

## Reject

Authorization inferred from UI state, provider organization as world permission, "admin can edit any runtime row", client-supplied attribution, private cognition in generic search or projection, secrets shared across planes, logging everything for debugging.
