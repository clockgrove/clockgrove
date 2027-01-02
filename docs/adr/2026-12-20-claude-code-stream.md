# ADR: Read Claude Code playtest events from the installed CLI

**Status:** Accepted

**Date:** December 20, 2026

**Applies to:** implementation Waves 0–9 (world toolchain playtests)

---

## Context

The playtest command launches the author's `claude` executable on PATH with a fresh home,
a restricted environment and a single guest MCP server. The offline journey substitutes a
scripted executable at that same boundary. Both players must produce the same run record
without saving raw output, which can contain guest credentials.

## Alternatives

- The Claude Agent SDK's `query` API manages an agent run. We found no standalone decoder
  in its public API for the stdout of an independently launched print-mode process.
- The Anthropic TypeScript SDK handles Messages API events. Claude Code also emits user
  messages carrying the results of tools the CLI executed.
- The official MCP client handles calls to the world. It cannot reconstruct the CLI's
  transcript from stdout or recover the model name from a game response.

## Decision

Allow a narrow format exception in `packages/world-toolchain/src/claude.mjs`. Use Node's
`readline` and `JSON.parse` for the CLI's `stream-json` output. Extract the reported model
and guest tool uses, then match user results by tool use ID. The world sends a separate
victory message after the JSON answer. Read the first text block or strip that exact
suffix when the CLI combines the blocks. Only the game answer determines a win.

## Consequences

Changes to CLI event shapes can leave fields missing. The installed journey in
`packages/world-toolchain/test/playtest.journey.test.ts` checks the mapping against real
guest responses. The manual cave workflow checks compatibility with the pinned CLI.
Revisit the exception if a maintained decoder accepts an existing print stream.
