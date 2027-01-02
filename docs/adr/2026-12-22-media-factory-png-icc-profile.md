# ADR: Media factory writes the PNG iCCP chunk itself

**Status:** Accepted

**Date:** December 22, 2026

**Applies to:** implementation Waves 6–9 (media factory photo cleaning)

---

## Context

The media factory makes a fresh sRGB JPEG from every photo it accepts. An iPhone HEIC is
encoded in Display P3. sharp's prebuilt libvips does not decode HEVC HEIC, so the factory
decodes it with `heic-decode` (`libheif-js`). That returns raw RGBA pixels with no colour
profile. sharp reads the profile from the HEIC header, but its raw-pixel input takes no
profile. Without the profile, sharp treats the P3 pixels as sRGB and the colours shift.

## Alternatives

- sharp's `withIccProfile` on the raw pixels converts to the named profile instead of
  tagging the input with it. Measured: a pure sRGB green came out stored as 117,251,76.
- `fast-png` 8.0.0 reads an embedded `iCCP` profile but cannot write one.

## Decision

Allow a narrow format exception in `apps/media-factory/src/clean.ts`. `pngWithProfile` has
sharp write the pixels as an uncompressed PNG. It then splices in an `iCCP` chunk right
after `IHDR`: the name `icc`, compression method 0, the profile compressed with
`node:zlib` `deflateSync`, and a CRC from `node:zlib` `crc32`. sharp then reads that PNG,
converts it from the embedded profile to sRGB and the factory encodes the JPEG. The code is
about twenty lines.

## Consequences

The chunk layout is fixed by the PNG specification.
`apps/media-factory/test/cleaning.journey.test.ts` checks that a real iPhone HEIC in Display P3
comes out as sRGB, and that a P3-tagged colour is converted rather than read as sRGB. Revisit the exception when a sharp release can tag raw input with a profile
without converting it.
