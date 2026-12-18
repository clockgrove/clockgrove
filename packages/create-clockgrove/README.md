![Clockgrove mark](https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png)

# create-clockgrove

Start a new Clockgrove world from a brief and play through its first quest.

## Quick start

Use Node.js 24.21.0 or newer with Git and Git LFS installed. Start in an empty directory.

The quest replay finds Chromium automatically on Linux only. On macOS and other platforms, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` in your shell to the full path of an installed Chrome or Chromium executable before running these commands. Skip the `npx playwright-core install chromium` line in that case.

```sh
curl -fsSLO https://raw.githubusercontent.com/clockgrove/clockgrove/main/worlds/fixture/world-brief.yaml
npx playwright-core install chromium
npm create clockgrove@latest -- --brief world-brief.yaml --dir my-world --author "World author"
cd my-world
npm run check
```

The generator makes the first commit after the quest passes. Try changing the keeper's world in `pack/` and run `npm run check` again. To start from a different idea, edit the [brief](https://github.com/clockgrove/clockgrove/blob/main/packages/simulator/docs/world-brief.md) and choose a fresh destination.

From `my-world`, run `npx clockgrove brief check --brief world-brief.yaml` to check the brief with the project's own CLI. For a global `clockgrove` command, run `npm install --global clockgrove`.

## What's in the box

- A local Git repository with your brief, editable world pack and a lockfile for the exact Clockgrove toolchain.
- An Assetgrove style guide and Git LFS rules for art and audio. Add `--look file.json` to supply your own look instead of the brief's preset.
- A browser build in `web/`, automated quest replay and a workflow to check future changes.
- An optional world-building skill for Claude Code, Codex or Copilot. To install it for Codex, for example, run these commands in your agent workspace.

```sh
npm install --global create-clockgrove
create-clockgrove install-skill --harness codex
```

Keep the global installation in place so the skill can find its tools. Start Codex and ask `$make-a-world` to turn your idea into a world.

## Requirements

- **Node.js 24.21.0 or newer**, npm, Git and Git LFS. The example uses curl to download the brief.
- **Chromium** for headless replay. Keep the executable path set for later runs of `npm run check` if you supplied one.
- An empty or new destination. Git keeps your configured identity. If you have none, `--author` supplies a local name with a placeholder address.

No GitHub account is needed for local work. To publish a private repository, add `--github owner/name` to the create command with `GH_TOKEN` or `GITHUB_TOKEN` set. This pushes the main branch and its LFS objects.

## Stability and docs

Before 1.0, generator options and templates can change between minor releases. In a fresh clone of your world, run `npm ci --ignore-scripts` and `npm run check` to use its locked tools.

- [Scaffolding guide](https://github.com/clockgrove/clockgrove/blob/main/packages/create-clockgrove/docs/scaffolding.md)
- [clockgrove](https://www.npmjs.com/package/clockgrove) builds, tests and runs worlds locally.
- [@clockgrove/client](https://www.npmjs.com/package/@clockgrove/client) connects an app or game to a running world.
