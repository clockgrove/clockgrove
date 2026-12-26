# Our own check for joined Ogg recordings

- Status: accepted
- Date: 2026-12-26

## Context

A voice memo must be one recording. Ogg lets recordings follow each other in one file (a chained
file). `music-metadata` 13.6, which reads our voice memos, adds their lengths together and reports
one track, with no warning and no option to refuse them. Without a length it reads only the start of
the file, so it can't be asked that way either.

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
