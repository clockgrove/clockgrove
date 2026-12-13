# ADR: Reused PostgreSQL Sessions in the Native Test Bridge

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Waves 0–9 (the native world-owner harness, `apps/runtime/test/world-owner/native-harness.ts`)  
**Scope:** test fixtures only; no deployed code (issue 1191)

---

## Context

The runtime opens one PostgreSQL connection per operation (`withHyperdrivePostgreSqlClient`). In production Hyperdrive pools them. The native harness connected workerd straight to the fixture's server through a byte-copying bridge, so every operation started a PostgreSQL backend: about 1,150 per heavy Tier 1 file, most of the file's PostgreSQL CPU.

## Decision

The bridge (`scripts/database/native-transport.mjs`) reuses sessions when the caller passes `reuseSessions`, as the native harness does for every file outside its `FRESH_SESSIONS` list. It reads the protocol 3 framing and interprets only:

- the startup packet: SSL and GSS encryption requests get `N`, as the fixture's server answers; a cancel request is copied to a new session; any other packet, byte for byte, is the reuse key;
- the client's Terminate, which it holds back;
- ReadyForQuery's status and the reset's CommandComplete.

A session goes back to the pool only when its client sent Terminate with nothing in flight, outside a transaction, and `DISCARD ALL` (PgBouncer's reset) then completes. The next client with the same startup packet gets the session's own opening messages, replayed. A message to an idle session ends it. Idle sessions count against the bridge's connection limit, and the bridge terminates them before it closes.

A file keeps a session per connection when a reused session would change what it tests: it counts every runtime session, refuses logins, terminates sessions or records load curves.

## What we looked at

- **PgBouncer, pgcat:** native binaries to install on every runner and sandbox, with their own configuration, for one test bridge.
- **`pg-gateway`:** server-side message handling for a Node process. It brings no pooling, so the bridge would still track the session's state, and adds a dependency.
- **`pg-protocol`:** node-postgres's parser decodes whole server messages into objects. The bridge forwards bytes and needs only message bounds and two fields, and the package is not a dependency of the scripts that hold the bridge.

None fits, so the exception applies. Revisit this if Miniflare's local Hyperdrive pools connections.
