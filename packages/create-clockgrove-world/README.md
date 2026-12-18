# Create Clockgrove world

Scaffold a separate Git repository from a validated world brief, initialize Assetgrove art direction,
build the pack and web target, and replay its quest before making the first commit.

```sh
npm create clockgrove-world@0.5.0 -- --brief world-brief.yaml --dir my-world --author "World author"
cd my-world
npm run check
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
The generated world records `create-clockgrove-world` 0.5.0 and pins its dependency on
`@clockgrove/world-toolchain` to exactly 0.4.0. The generator bundles the toolchain for offline
setup. A fresh clone uses `npm ci --ignore-scripts` to install the locked npm release, then
`npm run check` with Chromium installed. No engine checkout or `CLOCKGROVE_COMMIT` is required.
Both packages target scene protocol 1, recorded as
`"clockgroveProtocolVersion": 1` in their packed manifests.

## Subsystem contracts

- [Scaffolding contract](docs/scaffolding.md)

## Make a world with your agent

Install the packed release once; this also installs the pinned `assetgrove` and `clockgrove` CLIs.
Use the tarball path printed by `release:pack` until the package is released to npm:

```sh
npm install --global /absolute/path/create-clockgrove-world-0.5.0.tgz --ignore-scripts
```

From an empty workspace, install for your harness, then start it there:

```sh
# Claude Code: load the packaged plugin, then use /make-a-world:make-a-world
make-a-world-install --harness claude
claude --plugin-dir "$PWD/.clockgrove/make-a-world/plugin"
# Codex: use $make-a-world
make-a-world-install --harness codex
codex
# Copilot: use /make-a-world
make-a-world-install --harness copilot
copilot
```

Tell the agent your idea or attach a picture. Installation refuses to overwrite an existing skill.
Installed skill references record absolute CLI paths so agents can also find the bundled tools when
PATH differs. Keep the npm installation in place. No lifecycle scripts, API key, GitHub account or
payment are required for a local version 0. Restart the harness after installation if needed.

The operator qualification command runs one authenticated harness at a time on the candidate,
with Chromium installed and a new private evidence directory outside the checkout:

```sh
pnpm --filter create-clockgrove-world qualify:skill --harness claude --out /absolute/private/new-claude-run
```

Repeat with `--harness codex` and `--harness copilot`, each with its own new `--out` directory.
Each foreground run has a twenty-minute deadline and writes `qualification.json`, command results,
transcripts and session snapshots. Review the passing world check, the first-play notes offer,
the placeholder-art painted-art offer and native image support (the supplied picture is already used) before recording operator acceptance.
Live sessions and image support are operator-proven per issue decision `comment:7674771553`.
