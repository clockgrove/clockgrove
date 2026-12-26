# ADR: Captured decision inputs written as differences

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 25, 2026  
**Accepted baseline:** implementation Waves 0–9  
**Scope:** `clockgrove.decision_utility_inputs` (issue 2297)

---

## Context

Each routine decision records everything it was scored on. In Wickerfold that is about 158 KB, so a
chunk of 256 decisions sent about 40 MB. Two captures in a row differ by about 550 bytes. The record
must give back each capture byte for byte, since its SHA-256 and its replay depend on it.

## Decision

A row holds the whole canonical node, or a `NodeDelta` (`packages/application/src/node-delta.ts`) from
an earlier row's. A delta is a list of steps over a node's items: keep, drop, put, or change the next
item by steps of its own. The stored hash is of the whole capture, and a read checks it.

This is the dependency-policy exception for byte-for-byte deterministic output. What was looked at:

- **JSON Patch** (RFC 6902; `fast-json-patch`, `rfc6902`). A canonical node is nested arrays, so each
  step would name its place by a full path of indexes. `fast-json-patch` compares arrays index by index,
  so one thing put in shifts every later one into the patch. `rfc6902` aligns arrays by comparing every
  item of one with every item of the other, too slow for a world's things at every decision.
- **`jsondiffpatch`** needs a key for each item to align arrays, which a canonical node does not give.
- **A binary delta** (VCDIFF, zstd with a dictionary) needs both whole texts at every decision, and a
  native or WebAssembly module in the Worker.

The nodes of one command share what did not change, so comparing by reference first makes the delta's
cost follow what did.

**Rows by hash** (each part of the state stored once under its hash) was the other design. It needs a
new table with its own policies and retirement, and a question to the database about which parts it
holds. It was not needed.

## Consequences

- Reading a capture reads the rows it goes back to: at most 256, and at most about twice one capture's bytes.
- A row cannot be deleted while a later one goes back to it. Rows are removed only with their timeline.
- Rows written before this decision hold whole captures, which is what a row that names no other holds.
