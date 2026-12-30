# Scaffolding

Each scaffolder release pins the exact version of the [toolchain](../../world-toolchain/docs/distribution.md)
it bundles. Both staged manifests declare `clockgroveProtocolVersion` 1 for the engine's
scene protocol.

The CLI validates the brief through the bundled Clockgrove toolchain before creating a destination.
It rejects nonempty destinations and missing Git LFS without generated files. Git initializes `main`
and installs repository-local LFS hooks before any authored file is written. Assetgrove init writes
its bible, profile and library LFS attributes; the scaffold adds root art/audio LFS rules.
All scaffold subprocesses discard inherited repository-local Git environment overrides, including
injected configuration. Ordinary global identity configuration remains available. Before LFS
installation, the new repository pins `core.hooksPath` locally to `.git/hooks`, so shared global
hooks directories remain untouched. The scaffold verifies the repository root before staging.

The generated repository includes the source brief, generated pack, web builder, headless quest
check and CI workflow. Its manifest records the generator version, toolchain version,
source revision and tarball SHA-256. The generator runs once. The world's direct dependency
is `clockgrove` at that exact version. Scripts resolve it locally.

After npm has installed the generator, scaffolding uses the bundled toolchain offline and
retains `.clockgrove/toolchain.tgz` in the world. The committed lockfile points to the npm
registry and preserves the archive integrity digest. A clean `npm ci --ignore-scripts` fetches
the exact release unless npm already has those bytes cached. To prepare the cache offline
from the world root, run `npm cache add --offline .clockgrove/toolchain.tgz` before
`npm ci --offline --ignore-scripts`. With Chromium installed, run `npm run check`.

Assetgrove initialization is invoked from the scaffolder's own exact dependency.
Its official CLI runner executes offline doctor, checks readiness, then runs init in one isolated
subprocess, loading the command graph once while retaining the sanitized Git environment. A failed
doctor stops before init. Initialization uses the official tolerant pack context only after this gate, so developer settings naming an optional pack installed in another world cannot block a new free world. Missing optional packs stay visible in doctor output; settings are never rewritten.
Before forecasting in a second world, the skill restores an already-enabled missing add-on
with `npm install --ignore-scripts --save-dev @clockgrove/assetgrove-<name>@<version>`, using
the world's pinned Assetgrove version, which Assetgrove's own add-ons share, and commits its
dependency files. This changes no developer settings and runs no setup or model download.
The skill's `scripts/budget-estimate.mjs` resolves settings through the installed Assetgrove
CLI. If providers are absent, it copies the settings into a disposable external context with an
estimate-only gateway route, preserving the real state directory, caps and enabled add-ons. It
invokes only the real read-only `estimate`, never creates an executable plan or changes the
original settings, and removes that context on success or failure. Configured providers remain
authoritative. Thus fresh settings can forecast a world budget without a key;
the combined settings confirmation remains later, and the approved forecast is recomputed there.
Estimates keep strict add-on loading. Assetgrove 1.8.4 commands such as `extensions add`, `look sample` and
`bible preview` tolerate a missing add-on, as Assetgrove's own `doctor` does; the settings
confirmation of `extensions add` is unchanged. The one confirmation of caps and provider limit
(`settings change`) comes after publication, before the key and the first paid forecast. The ordinary Assetgrove CLI retains every command and exit code. The world also
installs that exact version from its vendored `assetgrove-<version>.tgz`, including bundled runtime
dependencies, so the key recipe's local server binary exists without a registry lookup.
The scaffold creates that archive from its already installed exact Assetgrove runtime with
`npm pack --offline --ignore-scripts`, including its bundled dependencies, LICENSE and notices,
then installs the resulting local archive. The outer distribution ships the runtime once instead
of carrying a duplicate archive. One foreground archive operation per world runs alongside the
disjoint doctor/init branch; installation waits for its terminal result. No registry, lifecycle
script, shared-runtime mutation or retry is involved.
The optional `--harness` selects Assetgrove's key recipe (default `claude-code`); the scaffold saves
only its harness key steps in `.clockgrove/assetgrove-key-recipe.json`, before any budget edit.
At key setup, run `node .clockgrove/key-recipe.mjs` from the world root. The committed recipe
contains portable `<configDir>`, `<stateDir>` and `<game>` placeholders, never machine paths or keys.
The reader uses the pinned Assetgrove settings resolver to expand the current developer’s paths,
including overrides, without rerunning init or changing the edited profile. Never commit the
resolved output; run the reader again after cloning or changing settings.
The person runs Assetgrove's own `keys` command from the world root, which asks for the key
without echo and registers `node <world>/node_modules/@clockgrove/assetgrove/dist/cli.js mcp`.
Inside a world, that entry point changes to the world root before starting the server, so
add-ons resolve from that world even when the harness starts in its parent workspace. The agent obtains running
spend totals through the server's `spend` tool (`action: status`, absolute profile path), whose
server-side access remains available while the prescribed sandbox denies direct shell reads
of the developer settings and ledger.
Reference images, environment files and replay screenshots are ignored.

After npm installs dependencies without lifecycle scripts, the generated check validates the brief,
builds the pack and web target, then executes every quest step in an installed browser. The replay
uses PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH when set, otherwise the newest Chromium headless shell
in PLAYWRIGHT_BROWSERS_PATH (default ~/.cache/ms-playwright), then system Chrome/Chromium, then
full Chromium from that cache. All game-target replays share this launcher and keep browser
configuration in their evidence directory. It never downloads a browser.
Success prints
the step count; failure names its step (or loading, or the finish after the last step), prints a
screenshot path only when one was captured, and exits nonzero. Only a successful
check leads to one Git commit. It holds every file the world's own `.gitignore` allows; the
person's global excludes don't apply. Failed worlds remain available for diagnosis without a commit.
For interactive play, `node .clockgrove/replay-world.mjs --serve` keeps the same loopback
server open and prints its URL without launching automation. Stop it with Ctrl+C.
Replaying remains owned by the game-target template, outside browser-free engine packages.

The package journey uses its real npm tarball in a fresh consumer, real Assetgrove and Chromium,
checks the generated repository independently, and commits a PNG to assert actual LFS storage.

The release bundles the official pinned Assetgrove CLI with esbuild and retains its skills, policy
files and emitted dependency licence notices. Module-relative asset URLs keep their original
package locations after bundling. This avoids distributing thousands of unused SDK source files;
initialization still executes Assetgrove's own CLI. Playwright remains its original distribution.
Assetgrove declares Node 26 as its floor. The bundle is compiled for Node 24 and its staged
manifest declares the starter's own `engines`, so `doctor` accepts Node 24; CI makes and runs a
world there. Assetgrove's optional peer packages (the ElevenLabs SDK, the MP4 encoder, storage
SDKs) are not shipped: the command that needs one names its install line.

Three dependencies have LGPL parts: `@audio/encode-mp3` (LAME, LGPL-2.0-or-later), `libheif-js`
(libheif, LGPL-3.0-or-later) and `mpg123-decoder` (mpg123, LGPL-2.1-only, inside an MIT wrapper).
Each ships whole, as its own unmodified package in Assetgrove's `node_modules`, loaded as a module and
replaceable, never bundled into other code. Their notices and licence texts are in the packages
and in Assetgrove's `THIRD_PARTY_NOTICES.txt`.

The MPL-2.0 packages `@soundtouchjs/core` and its dependency
`@soundtouchjs/interpolation-strategy-lanczos` also ship whole and unmodified as separate
modules. Assetgrove's `THIRD_PARTY_NOTICES.txt` includes the full MPL and identifies each
version and source directory in [SoundTouchJS](https://github.com/cutterbl/SoundTouchJS).

## Private publishing

Set `GH_TOKEN` or `GITHUB_TOKEN` to your own GitHub token, then run
`create-clockgrove publish --github owner/name` from the world root. Alternatively give
`--github owner/name` when scaffolding; publishing starts only after a passing check and commit.
The token needs permission to create a private personal/organization repository, push its contents
and file issues. No token is saved in Git configuration, URLs or command arguments. Git authentication
headers exist only in the child environment. Both Git and LFS use the validated named origin with
a process-local HTTPS URL override that replaces every stored origin URL and push URL (Git 2.46 or
later), including a stored matching SSH URL or push URL; the stored configuration is unchanged. Explicit
LFS endpoint overrides bind uploads to that repository despite local/global `.lfsconfig` and Git
endpoint settings; remote autodetection, href rewriting and caller-selected standalone agents are disabled.
Local bare-repository proof uses Git LFS's native `lfs-standalone-file` adapter explicitly; HTTPS
publishing uses the normal authenticated LFS API. The official
MIT-licensed Octokit REST SDK owns API calls.

Publishing requires `main`, no tracked changes and an absent or matching `origin`. It creates a
private repository without an initial commit, or resumes against the requested existing private
repository. Existing pushed main must be an ancestor available locally; unrelated history is refused.
No history force push occurs. Every advertised destination ref is fetched into an invocation-local
namespace, and all reachable commits are excluded from rewriting (including other branches and tags).
After each successful main push, a local `refs/clockgrove-published/<repository-id>` ref remembers that
published main. These roots are also excluded on later publishes, so switching destinations cannot
rewrite history already pushed elsewhere. There is one retained root per explicitly published
repository ID; it changes only after a successful main push.
Only unpushed commits with `world-author@users.invalid` are rewritten to the
signed-in user's numeric-ID GitHub no-reply address; trees, messages, timestamps and other authors
are preserved by Git plumbing (`cat-file`, `hash-object`, `update-ref`), modifying only identity
and parent headers in otherwise byte-preserved commit objects. A signed commit needing rewrite is refused. The repository-local placeholder email
is also replaced for future commits. Git LFS uploads the main history's objects before the main push.

The publisher examines Git-listed tracked and nonignored untracked JSON files for `world-feedback/1`.
Records are checked against the game target's `Feedback` contract (string positions, `nearest` null
or an id and label, base64 PNG screenshot); invalid records fail before remote changes. Reference-only images stay ignored. Each distinct record's
content hash appears in its issue's final marker; all existing issues, including closed issues, are
checked before filing. Issues retain note, pack/player/tick/position/nearest and command history as
compact JSON; the screenshot's SHA-256 identifies its original PNG, retained in the local record,
without uploading reference imagery. A record too large for GitHub's 65,536-character issue body still
publishes: its issue keeps those fields and as many of the most recent commands as fit, and states
how many earlier commands were left out of the full local record. The marker still hashes the whole record. Repository-local
receipts under `.git/clockgrove-publish.json` retain separate digest ledgers keyed by GitHub's immutable
numeric repository ID. Switching destinations retains both ledgers; recreating the same owner/name
gets a fresh ledger. Remote markers recover an interrupted response or missing receipt.

Before an issue POST, a publisher atomically creates `refs/clockgrove-feedback/<digest>` in the
requested repository with native Git's absent-ref lease and a unique claim object. Two clones cannot
both win. After a successful POST the same ref is atomically replaced with a completed claim retaining
the repository ID, digest and issue number, so edited issue markers cannot cause a repeat filing even
from a new clone. These refs are durable deduplication records, one per feedback digest; do not delete
them while feedback can be republished. This is the only force update, scoped to that owned claim ref.

A lost POST response retains its pending claim. An explicit rerun reconciles issue markers; if no issue
can be confirmed it refuses to POST again. After confirming all prior publishers have stopped, the owner
must inspect GitHub issues and restore the marker for an existing issue, or delete only that digest's
claim ref after confirming no issue was created. Pending claims never expire automatically. There are
no background retries. A local `.git/clockgrove-publish.lock` also serializes the same checkout; remove
a stale local lock only after confirming the old publisher has stopped.

The publishing journey uses the packed CLI and official SDK with a loopback GitHub API stand-in,
plus real local Git/LFS repositories. Live GitHub creation/push remains operator-proven on the PR
head in a private throwaway repository before merge (issue decision `comment:7670719106`).

## Packaged make-a-world skill

The npm release contains `plugin/.claude-plugin/plugin.json` and the shared
`plugin/skills/make-a-world` tree. The `make-a-world-install --harness <claude-code|codex|copilot-cli>` command installs
into a selected workspace (`--directory`, default current directory). Claude Code receives a
plugin directory loaded with `claude --plugin-dir`; Codex receives `.agents/skills/make-a-world`;
Copilot receives `.github/skills/make-a-world`. Existing destinations are refused. Installation
copies the skill without granting tools or executing harness hooks. The installed reference
`references/installed-tools.json` maps tool names to single-executable absolute argument arrays;
the executable package wrappers invoke Node through their installed shebangs. This lets harness
permissions name each exact tool rather than granting an absolute Node interpreter every script.
The agent reads it before invoking the packaged tools. The skill runs the bundled Clockgrove toolchain
through its private wrapper. For the global `clockgrove` command, install the CLI alongside the
generator with `npm install --global clockgrove create-clockgrove`. The generator also exposes
`assetgrove` and `assetgrove-prices` from its bundled Assetgrove release.

For [text-first worlds](../plugin/skills/make-a-world/references/text.md), the assistant keeps
a JSON draft and compiles each revision with `clockgrove pack from-text` into a fresh directory
beside the scaffold's web pack. The draft’s `time` selects play (default), own or either
independently of `policy.games`. [Night Market](../plugin/skills/make-a-world/references/night-market.json)
runs on its own without a game. Tidal Post advances with play and has one game.
Check visitor play and require a win for every declared game before committing the revision.
Use the look named in the person’s brief. An explicit `--look` file takes precedence over
`look.preset` during initialization. The built visitor policy carries the narrator's voice and permitted media,
also available in `presentation.json`. The pack includes an opening scenario and golden
reference for `clockgrove pack check`.
The person approves the look and the estimated project limit separately before either is set.
Neither approval authorizes publishing or generation.

Discovery layouts follow the official [Claude plugin reference](https://code.claude.com/docs/en/plugins/overview),
[Codex skill locations](https://developers.openai.com/codex/skills) and
[Copilot skill locations](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills).
There is no new runtime or provider API adapter. JSON serialization and process entry points use
Node built-ins; Assetgrove and the world toolchain retain their existing bundled implementations.

The assistant reads the [runtime catalogue](../plugin/skills/make-a-world/references/capabilities.json)
and interprets the entire brief before scaffolding or changing play. From the skill directory,
`node scripts/capabilities.mjs plan [id ...]` resolves its selections. With no IDs both result
lists are empty. The assistant applies `declarations` to editable pack source, checks the
pack and explains `unsupported` items to the person. Neither list grants permission to spend
or publish. The working plan names both client implementations. Only engine-neutral
components belong in the pack. For unavailable entries these components and libraries are
proposals. Supported navigation uses the pack component `clockgrove.obstacle` with a
`blockingRadius` to mark objects that obstruct walking. The engine plans routes and publishes
committed waypoints, speed and destination in the scene. The client notes describe how to
render that movement. Renderer implementation is tracked separately. For other capabilities,
mark an entry supported only when the SDK accepts the declaration and both clients implement it.
Run `node scripts/capabilities.mjs check` in the skill directory to validate the data.

The shared skill reads `.clockgrove/make-a-world.json` at every session start. Its bundled
`scripts/session.mjs` owns the offer transitions; the record is Git-tracked and never stores keys
or spending fields. The shared skill prescribes spending order and the required consents.
The first-play trigger offers notes, and the first look-refinement trigger offers pictures for the look. Painted art, sound, private GitHub backup and Pendulum also have
explicit triggers. An ignored offer returns once; at most one unsolicited offer appears in a reply.

Actual agent behavior is qualified by the operator on the delivered candidate, with an authenticated
harness and Chromium installed:

```sh
pnpm --filter create-clockgrove qualify:skill --harness claude-code --out /absolute/private/new-claude-run
```

Select `codex` or `copilot-cli` to qualify those harnesses separately. `--out` is required and must name
a new private directory outside every Git work tree (including unrelated repositories).
The driver rejects Git ancestors before packing or setup and always packs the recorded head;
there is no option to substitute a prebuilt tarball. Tracked and untracked source inputs must be
committed and clean before setup. The driver verifies the same clean revision again after packing
and after capturing fixtures, before starting any harness. Ignored additions in the recursively
copied plugin and world-template source trees are refused as uncommitted inputs. Ignored
dependency/cache files outside those trees are excluded.
One foreground run has a twenty-minute deadline,
with no automatic retry. The operator must sign in through each harness's own stored authentication;
provider and publishing tokens, shell startup overrides and unrelated environment variables are not inherited.
Claude runs with explicit fail-closed Bash sandboxing, workspace-scoped file reads, a command-prefix
allowlist containing the installed tools' exact absolute argument prefixes, no unsandboxed fallback
and no inherited hooks or MCP configuration. Codex uses its
workspace-write sandbox; Copilot explicitly requires its OS sandbox and disables GitHub MCP.
The driver resolves git, git-lfs, node and npm from the harness environment's PATH before
launch. Claude's sandbox read list includes their PATH locations and resolved target directories,
Node's `lib/node_modules` directory for a real `bin/node` installation, and the nearest real npm
package root whose `package.json` identifies npm. Standalone binaries retain only their directories;
no grant may expose the home directory, filesystem root or a workspace ancestor, including through
symlink aliases. Unused npx is neither required nor granted. Modules remain readable through
symlinked launchers. Credential deny rules and command grants remain unchanged.
Each run creates a short temporary directory under the host's temporary root, independent of
`--out`, for Unix sandbox sockets, and removes it on success or failure. Its path is recorded as
`temporaryDirectory` in `qualification.json`. npm caches and Assetgrove settings/state remain
inside the private workspace.
Sandbox prerequisites must be installed by the operator; the driver never retries without isolation.
Its `qualification.json` records the candidate revision, terminal status,
generated-world check and image support; adjacent command results, transcripts and session snapshots
let the operator inspect the first two due offers: notes at first play, then painted art at the
placeholder-art trigger. The fixture picture is recorded as used at creation, so pictures are not
offered again. Each reply lists its offers in a machine-readable manifest and labelled offer lines;
the driver compares their IDs with the session-record transitions and rejects declared offers absent
from the record. It does not infer offers or their value from prose vocabulary; the operator
reviews the replies for value-first wording and any unlabelled offers. Recorded-output tests prove only
the driver's selection and assertions. They do not replace the three authenticated sessions or
claim that a harness saw a picture. The operator reviews native image evidence and both replies
before recording acceptance, as required by decision `comment:7674771553`.

Assetgrove 1.8.4 lists core default route prices in `settings show --json` under `prices`.
The additive `assetgrove-prices [--json]` entry bundles Assetgrove's own `defaultRoutePrices` and
`renderPriceTable` directly; it reads no key and makes no provider request. No copied price logic
or invented price constants are maintained by the scaffolder. The bundler retains dependency notices.
