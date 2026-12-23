# @clockgrove/media-desk

The media desk lets players send a photo or a voice recording into a world. It is an optional
Node app: a world that does not turn it on deploys nothing for it, and the world itself never holds
or serves media.

A player sends a file together with a ticket the world signed. The desk holds the file in memory
where nobody can read it, checks it, makes a clean fresh copy, writes words for it (a description of
a photo, or the text of a recording) and keeps the copy through GroveStore in the world owner's
bucket. If any check fails, cannot run or runs out of time, the file is deleted and the sender gets a
plain reason that names only the category.

Every outside service (image matching, image checks, descriptions, transcription, the
personal-details judge and storage) sits behind a port in `src/ports.ts`, so each can be replaced.
Tests run offline with recorded answers.

## Running it

This part ships the desk library and its HTTP server (`createDesk`, `createDeskServer`). Keeping
through GroveStore and the `main.ts` that composes and starts the desk come in the next part.

## Licences and patents

The desk reads iPhone photos with `libheif-js`, under the LGPL; see [NOTICE.md](NOTICE.md). Reading
iPhone photos decodes HEVC, which patents may cover in some countries, so a desk's owner should check
before running it as a service.

## Subsystem contracts

- [Media desk](docs/media-desk.md): tickets, order of checks, refusals, policy by mode, cleaning,
  words checks, ports, adapters and HTTP routes.

## Checks

```sh
pnpm --filter @clockgrove/media-desk check
pnpm --filter @clockgrove/media-desk test
```
