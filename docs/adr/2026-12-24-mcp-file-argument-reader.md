# ADR: The world reads a file out of an MCP tool call itself

**Status:** Accepted

**Date:** December 24, 2026

**Applies to:** implementation Waves 6–9 (media desk uploads over `/mcp`)

---

## Context

An app that speaks only `/mcp` sends a photo or recording as a tool argument, in base64 (issue
2228). Such a call can be 34 MiB of JSON. The world must know who is sending before it reads the
file, must keep no copy, and must not read a file over the limit whole. `/mcp` otherwise takes
exchanges of at most 128 KiB, and the MCP SDK parses a body only whole.

## Alternatives

- Raising the `/mcp` limit: every exchange could then make a Worker hold tens of megabytes, and the
  file would be read before its sender was known.
- A streaming JSON parser. From their documented interfaces, `@streamparser/json` hands over a string
  once it is complete, so the file would be held whole, and `stream-json` gives strings in pieces but
  is built on Node streams. Neither was measured here.
- A link or one-time ticket to upload elsewhere: the owner ruled it out on December 24, 2026, since
  whoever holds it could send.

## Decision

Allow a narrow format exception in `apps/runtime/src/mcp-file.ts`. It is not a JSON parser. It reads
up to the 128 KiB limit; a body that fits is parsed by `JSON.parse` as before. In a longer one it
finds the string left open there, closes the brackets around it and gives that to `JSON.parse`. Only
when the result is a call whose last argument so far is `upload` does it go on: it passes the string
up to its closing quote on as bytes, decoded by `Buffer`, and lets the SDK parse the exchange with an
empty `upload`. Anything else over the limit is refused as before.

## Consequences

- `upload` must be the last argument of a large call; the tool says so, and a call with the sender,
  kind or place after it is refused with `file_not_last`.
- `apps/runtime/test/media-send.journey.postgres.test.ts` sends a file over 1 MiB through the MCP SDK's
  own client and compares every byte.
- If the SDK or a parser for Workers gains streamed string arguments, this file goes.
