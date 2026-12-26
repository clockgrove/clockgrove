# ADR: Call the private GroveIndex server over HTTP

**Status:** Proposed

**Date:** December 26, 2026

**Applies to:** implementation Wave 9 (search for brought photos and recordings, #1936)

---

## Context

GroveIndex 1.0.0 publishes its fetch client in the server package. Installing it also installs native model and database binaries and the install scripts of onnxruntime-node and protobufjs. There is no separate client package. This conflicts with the workspace dependency policy.

## Decision

Use Worker fetch and the existing contract decoders for the v1 collection operations. Supply GroveConvert's canonical document directly from screened segment offsets.

## Consequences

Clockgrove maintains the HTTP adapter. Test the wire contract against the separately installed GroveIndex 1.0.0 server with scripts disabled. Reconsider when a client-only SDK ships.
