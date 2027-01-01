# Releasing

## Release candidates

Only releases and nightlies produce receipts and immutable candidates.
**Actions → Quality → Run workflow** on `main` uploads `quality-evidence` without deploying.
Manually dispatch **Guarded release** to [deploy the fixture world's pin](infrastructure.md#deploying-a-world).

## npm packages

### Before changing make-a-world

Run these checks by hand before merging a skill change that will trigger a release.
Use a signed-in Claude Code with `claude plugin eval`, Node 24+, npm, Git LFS and
Chromium. Agent runs consume Claude usage. The task needs no provider key or paid
world services. Review the cases first because the task grants shell and file access.

From the repository root, install the candidate so the skill has its tool paths.
Give both arms the same generator and copy the unpackaged cases beside the skill.

```sh
work=$(mktemp -d)
archive=$(node packages/create-clockgrove/release/pack.mjs "$work")
npm install --prefix "$work" --offline --ignore-scripts --no-audit --no-fund "$archive"
export PATH="$work/node_modules/.bin:$PATH"
make-a-world-install --harness claude-code --directory "$work"
plugin="$work/.clockgrove/make-a-world/plugin"
cp -R packages/create-clockgrove/plugin/evals "$plugin/"
cd "$work"
claude plugin eval "$plugin" --no-publish --ablation none --tag loading
claude plugin eval "$plugin" --no-publish --ablation with-without --tag task --allow-tools Bash Write Edit
```

Check both missed and unwanted loads. Compare task scores and replay results with
and without the plugin. Skill use alone earns no task points. Inspect timeouts and
tool denials before interpreting a low score. Keep reports local and remove the
temporary directory after review. CI only checks case structure and packaging.

### How a release happens

Every `main` push automatically runs **Client release** (`.github/workflows/client-release.yml`)
for `@clockgrove/client`, `@clockgrove/media-factory`, `clockgrove` and `create-clockgrove`.

Choose **Actions → Client release → Run workflow** on `main` to set the release input.
Pushes always use `auto`. The build checks all four packages against npm before packing.

- `auto` keeps the 0.x rule. Start at 0.1.0 and raise the minor version for each change.
  A push cannot cross into 1.0.0.
- Choose `1.0.0` once to publish all four packages, including unchanged ones, from the
  same checkout. This requires every package to be below 1.0.0 or unpublished.
- After launch, review changes since each package's highest stable npm version. Choose
  the largest bump required anywhere in the release. Use `major` for any incompatible
  change, including removals, `minor` for compatible additions and `patch` for compatible
  fixes only. Apply that bump to each affected package's own version, resetting lower
  components to zero. Compatibility shims are unnecessary.
- After launch, a push or an unclassified dispatch fails before staging. Dispatch with
  the reviewed choice to release. Unknown choices and a partially completed launch
  also block new builds.

If publication stops during the 1.0.0 launch, re-run the failed **publish** job in
the original workflow run. It downloads the same release tarballs and skips a
package only if npm's latest stable version is 1.0.0 and its SHA-512 integrity
matches the verified archive. A mismatch stops the job. Remaining archives
publish in the original order with provenance.

The build and publish jobs proceed as follows.

1. Compare packed contents against npm's latest, ignoring `version` and `clockgroveRevision`.
   Stage changed packages and their release partners, or all four for 1.0.0.
   Leave source versions at `0.0.0`.
2. Recheck archive identity, digests and registry versions. Publish staged tarballs via
   OIDC (`npm publish --provenance --access public`). Hold the `client-release` concurrency
   group until npm lists every published version and serves its archive.

A maintainer publishes the first factory version and registers trusted publishing.
If either the factory or toolchain changes, publish both from one revision, factory first.
The toolchain pins the factory version. The generator embeds the exact toolchain archive,
downloading it from npm for generator-only releases to preserve
[lockfile integrity](../../packages/create-clockgrove/docs/scaffolding.md).

Preview the launch in a disposable checkout with
`node scripts/ci/npm-release.mjs dry-run "$(mktemp -d)" 1.0.0`.
Replace the last argument with `auto`, `major`, `minor` or `patch` to preview that choice.
This reads npm, builds the same archives and prints the selected names and versions
without publishing. It restores source manifests on exit. Omit the choice for the
offline **Quality** package checks at source versions with `npm publish --dry-run`.

### One-time setup

Restrict GitHub's `npm-release` environment to `main` without reviewers.
Grant only the publish job `id-token: write`. Keep npm tokens outside GitHub.

Trusted publishing requires existing packages (`npm help trust`). Owners register
new names under a separate tag at a lower version like `0.0.0` without workflow
provenance. Reserve releases for CI. The client already exists.

Before the first release, sign in with package write access and two-factor authentication.
Use npm 11.15 or later. Run the trust command for each package that still needs it.

```sh
npm login --auth-type=web
npm trust github @clockgrove/client --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github @clockgrove/media-factory --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github clockgrove --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github create-clockgrove --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm logout
```

Verify repository, workflow and environment in each package's **Settings → Trusted publishing**.
Under **Publishing access**, select “Require two-factor authentication and disallow tokens”.

## The `@clockgrove/client` package

The [client](../../packages/client/README.md#published-package) bundles the protocol dependency-free.
Run `pnpm --filter @clockgrove/client run release:pack`, then `release:verify` and
`release:check` on the printed tarball. Verification checks checksum, manifest,
compiled files, notices and an external typed consumer. Release checks reject
other names, other public workspaces and published versions.
See `packages/client/test/package.journey.contract.test.ts`. `prepublishOnly` blocks source publication.

## World toolchain

`pnpm --filter clockgrove release:pack -- <directory>` stages a
[self-contained tarball](../../packages/world-toolchain/docs/distribution.md) and SHA-256 sidecar without publishing.
World and engine workspaces stay private.

### What counts as a deploy change

The packed `clockgrove` manifest records its source commit as `clockgroveRevision`.
Worlds call `.github/workflows/deploy.yml` at that commit.
Even with identical CLI bytes, changing that workflow or its inputs requires a new pin.
At pack time `scripts/ci/deploy-digest.mjs` hashes their tracked paths, modes and blob IDs
at that commit into `clockgroveDeployDigest`.

- Admission uses `scripts/ci/select-candidate.mjs`, evidence schema and checklist.
  Installation uses `scripts/ci/toolchain.sh`, package manifests, `pnpm-workspace.yaml` and `pnpm-lock.yaml`.
- Deployment and provisioning use `scripts/world-deploy.mjs`, `scripts/infra-plan.mjs`,
  `scripts/ci/build.mjs`, `scripts/ci/build-metadata.mjs`, `apps/runtime/` Worker entries,
  TypeScript configuration, `infra/environments/`, `infra/opentofu/` modules and provider lock.
  The build bundles only `infra/wrangler/ci.json` and `infra/wrangler/mcp-fixture.json`.
  Player checks use the image built from `apps/media-factory/`.
  World deployments exclude `local.json`.
- Database setup uses `scripts/database/migrate.mjs`, `scripts/database/` grants, `db/schema/` and `db/upgrades/`.
- Ship the pinned starting digest and all [forward upgrades](database.md#schema-upgrades). Start with a fresh database for the first deployment at this baseline. Subsequent releases must preserve kept data.
- Verification uses `scripts/test-cloud.mjs`, `tests/cloud/`, `vitest.workspace.ts` and
  `worlds/fixture/` manifest, resources and deploy settings. Even with `--project cloud`,
  Vitest loads project configurations under `packages/*` and their imports.

The digest includes transitive static imports discovered by esbuild. When a deploy step
starts another process or reads a new data file, add that input to
`scripts/ci/deploy-digest.mjs`.

The release comparison keeps the digest. A changed digest stages a new toolchain
and a generator embedding that archive. The first comparison with an unstamped
npm archive also stages both once. Unrelated docs, tests and workflows leave the digest
unchanged, so otherwise identical packages skip publication.
