# @clockgrove/media-desk

The media desk lets players send a photo or a voice recording into a world. It is an optional
Node app: a world that does not turn it on deploys nothing for it, and the world itself never
holds media.

A signed-in player sends a file to the world, which passes it on with a one-use request it signed. The desk holds the file in memory
where nobody can read it, checks it, makes a clean fresh copy, writes words for it (a description of
a photo, or the text of a recording) and keeps the copy through GroveStore in the world owner's
bucket. If any check fails, cannot run or runs out of time, the file is deleted and the sender gets a
plain reason that names only the category.

Every outside service (image matching, image checks, descriptions, transcription, the
personal-details judge and storage) sits behind a port in `src/ports.ts`, so each can be replaced.
Tests run offline with recorded answers.

## Running it

`pnpm --filter @clockgrove/media-desk start` composes the desk from its environment and starts it;
its container image (`Dockerfile`) runs the same command, and a world's own deploy runs that image
([running a world's desk](../../docs/runbooks/media-desk-deploy.md)). Drawn pictures, uploads and making are
turned on separately in `MEDIA_DESK_PARTS`, and each asks only for the keys, storage and budget it
uses: drawn pictures alone need no provider, store or budget. Uploads keep files through GroveStore
in two stores in the owner's bucket: a holding store and a kept store. The
settings, and how keeping works, are in [the contract document](docs/media-desk.md#running-the-desk).

## Licences and patents

The desk reads iPhone photos with `libheif-js`, under the LGPL; see [NOTICE.md](NOTICE.md). Reading
iPhone photos decodes HEVC, which patents may cover in some countries, so a desk's owner should check
before running it as a service.

## Subsystem contracts

- [Media desk](docs/media-desk.md): tokens, order of checks, refusals, policy by mode, cleaning,
  words checks, ports, adapters, HTTP routes and pictures drawn from a world's look file.

## Checks

```sh
pnpm --filter @clockgrove/media-desk check
pnpm --filter @clockgrove/media-desk test
```
