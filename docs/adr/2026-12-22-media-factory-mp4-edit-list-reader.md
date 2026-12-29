# ADR: Media factory reads a recording's boxes up to its edit list itself

**Status:** Accepted

**Date:** December 22, 2026

**Applies to:** implementation Waves 6–9 (media factory recording cleaning)

---

## Context

The media factory copies a recording's AAC packets into a fresh MP4 with `mediabunny`. Mediabunny
applies an edit list's start but not its end, so the factory must read the sound track's edit list
and copy only what plays. The owner decided on 2026-12-23 that the parser either accounts for
every byte or the file is refused. Every scan of boxes on the way to the edit list returns a
complete list, whose boxes exactly fill their parent, or a failure. The copying function takes
the validated edit range as its argument, and only the parser can make one.

## Alternatives

- `mp4box` 2.6.0 read the edit list before this decision. Its parser is lenient: it read an
  entry's rate from bytes past a short `elst`, kept going after trailing bytes, and skipped
  boxes it did not know. Review found two ways through it: one appended byte, and a list
  declaring more entries than it holds. A bounds check beside it still trusted mp4box for
  everything else, and it skipped a parent it could not scan. mp4box has no strict mode.
- `mediabunny` 1.66.8 does not expose the edit list. Its demuxer is also lenient about
  trailing and unknown boxes.
- `music-metadata` reads tags and duration, not edit lists.

## Decision

Allow a narrow format exception in `apps/media-factory/src/clean.ts`. `readEditRange` reads the
boxes on the way to the edit list and nothing else:

- the file's top level
- the movie
- the one track
- its media handler
- its edit box

Each level must be filled exactly by box types the factory knows there. A trailing byte, a box
that runs past its parent, a zero size, a size smaller than its header, an unknown type, or an
unknown version refuses the file. The track must be a sound track. The edit list must be version
0 or 1, hold exactly the bytes its count declares, and have one edit of the media at normal speed.
The reader is about a hundred lines. `EditRange` can only be made by the parser, and the copy
takes one. Mediabunny still reads the sample tables and the packets.

## Consequences

The box layout is fixed by ISO/IEC 14496-12. `apps/media-factory/test/cleaning.journey.test.ts`
damages the Voice Memos sample's header boxes in 300 seeded ways: a byte inserted, removed or
flipped. Each damaged file is either refused, or copied to exactly the packets its own edit
plays. A recording with a box type that is not on the lists is refused, even if a player could
play it. Widen a list only when a real sample needs it. Revisit the exception when a maintained
MP4 parser offers a strict mode that refuses what it does not fully account for.
