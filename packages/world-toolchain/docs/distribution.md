# World toolchain distribution

`release/pack.mjs` bundles existing brief and pack commands with esbuild, plus production and test
variants of the web game target. It stages a publishable manifest, README, MIT licence, executable
CLI files and browser assets in a temporary directory. It writes one npm tarball and SHA-256
sidecar to the caller's output directory, then removes staging. The packed manifest records the
exact source Git revision as `clockgroveRevision`.

Consumers pin the version. Exported `./clockgrove` and `./web` resolve to executable files; callers
launch them with their own Node executable rather than finding Clockgrove on PATH. Brief and pack
commands retain the simulator CLI envelope and refusal paths. Hosted runtime commands stay out.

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
fixture brief check, generation and build, then verifies both web variants. This proves the
distribution prerequisite, not completed scaffolding or browser replay.

Bundled dependency notices come from emitted modules. The snowball-stemmers 0.6.0 npm tarball omits its license; the distribution includes the authentic upstream BSD-3-Clause notice from the pinned source in the provenance inventory, alongside its declared ISC metadata. The PostgreSQL English stopword copyright and license are also retained.
