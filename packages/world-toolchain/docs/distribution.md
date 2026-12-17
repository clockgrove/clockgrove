# World toolchain distribution

`release/pack.mjs` bundles existing brief and pack commands with esbuild, plus production and test
variants of the web game target. It stages a publishable manifest, README, MIT licence, executable
CLI files and browser assets in a temporary directory. It writes one npm tarball and SHA-256
sidecar to the caller's output directory, then removes staging. The packed manifest records the
exact source Git revision as `clockgroveRevision`. Version 0.3.0 declares scene protocol 1
in `clockgroveProtocolVersion`. The scene projection has a separate version.

Consumers pin the version. Exported `./clockgrove` and `./web` resolve to executable files; callers
launch them with their own Node executable rather than finding Clockgrove on PATH. Brief and pack
commands retain the simulator CLI envelope and refusal paths. Hosted runtime commands stay out.

The installed `clockgrove` executable accepts `brief check --brief <file>` to validate a
[world brief](../../simulator/docs/world-brief.md), `pack from-brief --brief <file> --out <directory>`
to generate editable source and `pack build --pack <directory> --out <artifact>` to compile it.
For a pack with a visitor policy and `game.json`, `clockgrove pack winnability --pack <directory>`
[checks the private game](../../simulator/docs/private-game.md#check-winnability) from visitor
entry, including whether a win remains possible after detours.

`clockgrove pack check --pack <directory>` runs the simulator's
[external pack checks](../../simulator/docs/conformance.md#installed-conformance) on one source pack.
Staging bundles the worker with esbuild. Running it requires the optional peer `wrangler@4.171.0`
for Miniflare and real workerd. The CLI returns `result.reports` on success or the failed check in
`refusal.code`, such as `golden-match` or `workers-runtime`. The other commands
remain usable offline without Wrangler. Pass an absolute path or one relative to the current directory.
The conformance journey compares Node and workerd reports and verifies rejection of a changed golden.

`world check --brief <file> --pack <directory> --out <artifact>` validates the brief, then
rebuilds the pack artifact in the same process using the existing brief-check and pack-build
implementations. It retains pack build's refusal when the output already exists and never removes
a caller-supplied path. The generated world checker removes only its known `artifact.json` before
calling this command. It stops at the first refusal, retaining the
original refusal code and path in the `world check` envelope. Success returns the ordinary
pack-build result. Generated worlds use this fixed two-stage route before web generation and
browser replay, avoiding a second toolchain process without skipping either validation.

The web command copies prebuilt assets plus a caller-provided artifact, map and presentation into
`--out`, with the package's LICENSE and THIRD_PARTY_NOTICES.txt, because the bundles redistribute
third-party code. `--test` selects the game target's feedback/quest harness. Generation does not install
dependencies, launch a browser, mutate the pack or contact a service. Browser replay remains the
game-target template's responsibility.

The package journey installs the tarball offline in an empty temporary project, executes the real
fixture brief check, generation and build, checks a winning walkthrough and verifies both web variants.

Bundled dependency notices come from emitted modules. The snowball-stemmers 0.6.0 npm tarball omits its license; the distribution includes the authentic upstream BSD-3-Clause notice from the pinned source in the provenance inventory, alongside its declared ISC metadata. The PostgreSQL English stopword copyright and license are also retained.
