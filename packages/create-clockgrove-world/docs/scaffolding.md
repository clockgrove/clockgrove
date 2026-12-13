# Scaffolding

The CLI validates the brief through the bundled Clockgrove toolchain before creating a destination.
It rejects nonempty destinations and missing Git LFS without generated files. Git initializes `main`
and installs repository-local LFS hooks before any authored file is written. Assetgrove init writes
its bible, profile and library LFS attributes; the scaffold adds root art/audio LFS rules.
All scaffold subprocesses discard inherited repository-local Git environment overrides, including
injected configuration. Ordinary global identity configuration remains available. Before LFS
installation, the new repository pins `core.hooksPath` locally to `.git/hooks`, so shared global
hooks directories remain untouched. The scaffold verifies the repository root before staging.

The generated repository includes the source brief, generated pack, web builder, headless quest
check, CI workflow and immutable toolchain tarball. Its manifest records the toolchain version,
source revision and tarball SHA-256. Scripts resolve the pinned dependency locally rather than
using Clockgrove from PATH. Assetgrove is invoked from the scaffolder's own exact dependency.
Reference images, environment files and replay screenshots are ignored.

After npm installs dependencies without lifecycle scripts, the generated check validates the brief,
builds the pack and web target, then executes every quest step in an installed browser. The replay
uses PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH when set, otherwise the newest Chromium headless shell
in PLAYWRIGHT_BROWSERS_PATH (default ~/.cache/ms-playwright), then system Chrome/Chromium, then
full Chromium from that cache. All game-target replays share this launcher and keep browser
configuration in their evidence directory. It never downloads a browser.
Success prints
the step count; failure prints its step and screenshot path and exits nonzero. Only a successful
check leads to one Git commit. Failed worlds remain available for diagnosis without a commit.
Replaying remains owned by the game-target template, outside browser-free engine packages.

The package journey uses its real npm tarball in a fresh consumer, real Assetgrove and Chromium,
checks the generated repository independently, and commits a PNG to assert actual LFS storage.

The release bundles the official pinned Assetgrove CLI with esbuild and retains its skills, policy
files and emitted dependency licence notices. Module-relative asset URLs keep their original
package locations after bundling. This avoids distributing thousands of unused SDK source files;
initialization still executes Assetgrove's own CLI. Playwright remains its original distribution.
