# ADR: Reused PostgreSQL Sessions in the Native Test Bridge

**Status:** Accepted  
**Version:** 1.1  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Waves 0–9 (the native world-owner harness, `apps/runtime/test/world-owner/native-harness.ts`)  
**Scope:** test fixtures only; no deployed code (issues 1191, 2051)

---

## Context

The runtime opens one PostgreSQL connection per operation (`withHyperdrivePostgreSqlClient`). In production Hyperdrive pools them. The native harness connected workerd straight to the fixture's server through a byte-copying bridge, so every operation started a PostgreSQL backend: about 1,150 per heavy Tier 1 file, most of the file's PostgreSQL CPU.

## Decision

The bridge (`scripts/database/native-transport.mjs`) reuses sessions when the caller passes `reuseSessions`, as the native harness does for every file outside its `FRESH_SESSIONS` list. It reads the protocol 3 framing and interprets only:

- the startup packet: SSL and GSS encryption requests get `N`, as the fixture's server answers; a cancel request is copied to a new session; any other packet, byte for byte, is the reuse key;
- the client's Terminate, which it holds back;
- ReadyForQuery's status and the reset's CommandComplete.

A session goes back to the pool only when its client sent Terminate with nothing in flight, outside a transaction, and `DISCARD ALL` (PgBouncer's reset) then completes. The next client with the same startup packet gets the session's own opening messages, replayed. A message to an idle session ends it. Idle sessions count against the bridge's connection limit, and the bridge terminates them before it closes. A client past that limit waits for its turn, as a pooler's does, and is never refused: the runtime opens a connection per operation, so a refusal fails whatever operation drew it (issue 3117).

A file keeps a session per connection when a reused session would change what it tests: it counts every runtime session, refuses logins, terminates sessions or records load curves.

## Counting statements

`act-preparation.journey.postgres.test.ts` (issue 2051) proves how many connections and round trips an act makes, and which statements, from what the runtime sends. A loopback proxy (`distantDatabase`) hands it each client chunk unchanged. The test reads the protocol 3 framing (the startup message's length, then a type and a length) and interprets only:

- Parse and Query, for the statement's text;
- Sync and Query, each of which ends a group of statements. A single write can contain several groups.

The proxy forwards bytes unchanged. The transaction flight test holds replies before forwarding them to check which statements have arrived and whether the caller has continued.

## What we looked at

- **PgBouncer, pgcat:** native binaries to install on every runner and sandbox, with their own configuration, for one test bridge.
- **`pg-gateway`:** server-side message handling for a Node process. It brings no pooling, so the bridge would still track the session's state, and adds a dependency.
- **`pg-protocol`:** node-postgres's parser decodes whole server messages into objects. The bridge forwards bytes and needs only message bounds and two fields, and the package is not a dependency of the scripts that hold the bridge.

For counting statements:

- **`pg-protocol`:** its parser reads only what a server sends (ReadyForQuery, not the statement asked), and its serializer only writes client messages.
- **`pg-gateway`:** it is the server's side of a connection (0.3 beta), so the test would have to answer the handshake and proxy through it, and would then count its behaviour too.
- **`pg_stat_statements`, server logs:** they count statements, not connections and round trips, and mix in the owner's own work without its order.

None fits, so the exception applies. Revisit this if Miniflare's local Hyperdrive pools connections.
