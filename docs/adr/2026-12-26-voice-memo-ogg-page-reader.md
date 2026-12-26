# ADR: The runtime checks for joined Ogg recordings itself

**Status:** Accepted

**Date:** December 26, 2026

**Applies to:** implementation Wave 9 (voice memo check, #2407)

---

## Context

A voice memo must be one recording. Ogg lets recordings follow each other in one file (a chained
file). `music-metadata` 13.6, which reads our voice memos, adds their lengths together and reports
one track, with no warning and no option to refuse them. Without a length it reads only the start of
the file, so it can't be asked that way either.

## Alternatives

- `music-metadata` 13.3 stopped after the first recording, so the bytes left over gave a second one
  away. Staying on it would keep the check working only until the next update.
- A second Ogg library would read the whole file again to answer one question.

## Decision

`isChained` in `apps/runtime/src/ingestion-audio.ts` walks the page headers after
`music-metadata` has accepted the whole file. It reads two things from each page: the flag that a
stream starts here, and the segment sizes, which say where the next page is. All streams of one
recording start before any data, so a start after data is a second recording, and the file is
refused. It reads no audio and no metadata, and it reports nothing but yes or no.

## Consequences

The page layout is fixed by RFC 3533. `apps/runtime/test/ingestion.journey.postgres.test.ts` refuses
two joined recordings, short and long, and two tracks side by side. Remove the check when
`music-metadata` reports or refuses chained files itself.
