# Create Clockgrove world

Scaffold a separate Git repository from a validated world brief, initialize Assetgrove art direction,
build the pack and web target, and replay its quest before making the first commit.

```sh
create-clockgrove-world --brief world-brief.yaml --dir my-world --author "World author"
```

Git and Git LFS are required. Install Chromium before scaffolding with
`npx playwright-core@1.61.1 install chromium`, or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.
`--look file.json` passes an Assetgrove look to init. Without it, the brief's preset is used;
`neutral` selects Assetgrove's documented defaults. Existing Git identity is preserved. If absent,
`--author` creates a repository-local identity with the placeholder address `world-author@users.invalid`.
The scaffold stays local unless you pass `--github owner/name`. To publish later, set your own
`GH_TOKEN` (or `GITHUB_TOKEN`) and run `create-clockgrove-world publish --github owner/name`
from the world root. The repository is private; `main` and its LFS objects are pushed.

Build the independently installable npm package with `pnpm --filter create-clockgrove-world release:pack -- <output>`.
The resulting tarball exposes the bin used by `npm create clockgrove-world` after registry release.
The Clockgrove toolchain is bundled at its exact version and source revision, then vendored into
each generated world so it can install before the toolchain's first registry release.

## Subsystem contracts

- [Scaffolding contract](docs/scaffolding.md)
