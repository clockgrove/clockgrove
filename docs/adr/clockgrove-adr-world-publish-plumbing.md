# ADR: Byte-preserving world publishing with native Git

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Waves 0–9  
**Scope:** create-clockgrove-world publishing

---

## Context

Publishing replaces placeholder identities only in commits not reachable from any published
destination ref. Git commit bodies may contain non-UTF-8 names, messages and extension headers.
Decoding and re-encoding those bytes changes history outside the authorized identity rewrite.

## Decision

Use the maintained native Git executable for object parsing, storage, transport and compare-and-swap
ref operations, and the existing official Octokit SDK for GitHub API calls. Keep `cat-file` output as
a buffer. Transform only parent and placeholder identity headers through a one-byte Latin-1 mapping,
and concatenate the untouched message buffer. Git's `hash-object` owns object framing and hashing.

This is the dependency-policy exception for byte-for-byte deterministic output. Node Git libraries
such as isomorphic-git's parsed commit read/write interfaces decode messages and reconstruct commit
fields; they do not preserve arbitrary opaque headers and original message bytes. Native Git plus
the narrowly scoped byte transform avoids a second Git transport implementation and preserves all
other bytes. No provider wire protocol is implemented by hand.

Repository-wide per-digest claim refs use native Git's absent-ref lease, with a unique annotated-tag
object per claimant. Completed claims retain the immutable repository ID and issue number. Pending
claims never expire, because a lost issue response must not authorize a duplicate POST. The explicit
owner recovery procedure is documented in the scaffolding contract.

## Consequences

Publishing requires the existing Git and Git LFS tools. Signed commits that require rewriting are
refused. One durable ref per feedback digest and separate local ledgers per immutable repository ID
protect deduplication across clones, edited markers, destination changes and recreated repositories.
The packed publishing journey proves the byte transformation, published-branch exclusion, claims
and actual LFS bytes; the recorded owner decision reserves the live API call for the operator.
