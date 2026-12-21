# Releasing

## Release candidates

Receipts and immutable candidates are built for releases and nightly only.

Cut one with **Actions → Quality → Run workflow** on `main`, which uploads `quality-evidence`. Cutting one deploys nothing; **Guarded release**, dispatched by hand, deploys the fixture world's pin ([Deploying a world](infrastructure.md#deploying-a-world)).

## npm packages

The **Client release** workflow (`.github/workflows/client-release.yml`) publishes
`@clockgrove/client`, `clockgrove` and `create-clockgrove`.
Only staged tarballs go to npm. The world packages keep their workspace manifests private.

### How a release happens

Every push to `main` runs **Client release**, and nobody approves it:

1. The build packs each package and compares its contents with npm's latest release of it,
   ignoring the manifest's `version` and `clockgroveRevision`. Identical packages are skipped.
   Each changed one gets the next version: before 1.0, npm's latest with the minor version
   raised. The source manifests keep `0.0.0`. Never edit a package's version in a pull request.
2. The publish job checks archive identity, digests and registry versions again. It then runs
   `npm publish` with `--provenance --access public` using the job's OIDC identity. It holds
   the `client-release` concurrency group until npm lists every version it published, so the
   next run compares against them.
3. Pull requests preview the packages in the **Quality** checks share with
   `npm publish --dry-run` at the source versions. To reproduce locally, run
   `node scripts/ci/npm-release.mjs dry-run "$(mktemp -d)"`. For recovery, use
   **Actions → Client release → Run workflow** on `main`.

The toolchain goes out before the generator. When both advance together, the generator
embeds the same toolchain bytes that CI publishes. A generator-only release downloads the
exact toolchain version from npm so [generated lockfiles](../../packages/create-clockgrove/docs/scaffolding.md)
retain the registry archive's integrity digest.

### One-time setup

Restrict the GitHub `npm-release` environment to `main`, with no required reviewers. npm's trusted
publisher names that environment.
Only the publish job has `id-token: write`. Keep npm tokens out of GitHub.

Configure trusted publishing separately for each package **before its first release**.
The npm CLI requires the package to exist first (`npm help trust`). If a name is new,
the owner must first register it on npm using a lower bootstrap version, such as `0.0.0`,
under a separate tag. That registration lacks workflow provenance. Reserve the actual
release version for CI. The client has already been bootstrapped.

With package write access, two-factor authentication and npm 11.15 or later, run the
corresponding command for each package that still needs trust configured.

```sh
npm login --auth-type=web
npm trust github @clockgrove/client --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github clockgrove --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github create-clockgrove --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm logout
```

Verify the repository, workflow and environment under **Settings → Trusted publishing**
on each npm package. Under **Publishing access**, choose "Require two-factor authentication
and disallow tokens".

## The `@clockgrove/client` package

The [client](../../packages/client/README.md#published-package) bundles the client-facing
protocol without dependencies. Run `pnpm --filter @clockgrove/client run release:pack`,
then `release:verify` and `release:check` on the printed tarball. Verification checks
the checksum, manifest, compiled files and notices and runs a typed consumer outside
the workspace. The release check refuses other package names, other public workspaces
and versions already on npm. `packages/client/test/package.journey.contract.test.ts`
covers these commands. The `prepublishOnly` hook refuses publication from source.

## World toolchain

`pnpm --filter clockgrove release:pack -- <directory>` stages a self-contained
`clockgrove` tarball and SHA-256 sidecar. Its source workspace stays private,
as do engine workspaces. The packed manifest records the source commit. The
[distribution contract](../../packages/world-toolchain/docs/distribution.md) defines its surface.
Registry publishing belongs to release operations; this command only creates an artifact.

### What counts as a deploy change

A world calls `.github/workflows/deploy.yml` at the commit named by its pinned
`clockgrove` package's `clockgroveRevision`. A change to that workflow or the
files it uses therefore needs a new npm pin even when the bundled CLI is unchanged.

At pack time, `scripts/ci/deploy-digest.mjs` hashes tracked paths, file modes and
Git blob IDs at that revision into the manifest's `clockgroveDeployDigest`.
The digest covers the workflow, the following entry points and their transitive
imports, and the data files they read.

- `scripts/ci/select-candidate.mjs` controls admission. `scripts/ci/toolchain.sh`,
  package manifests, `pnpm-workspace.yaml` and `pnpm-lock.yaml` determine what gets installed.
- `scripts/world-deploy.mjs`, `scripts/infra-plan.mjs` and their imports build the
  worker and provision resources. The digest includes `scripts/ci/build.mjs`,
  `scripts/ci/build-metadata.mjs`, the Worker entries in `apps/runtime/`, TypeScript
  configuration, `infra/environments/`, `infra/wrangler/` and the OpenTofu modules
  and provider lock in `infra/opentofu/`.
- Database setup uses `scripts/database/migrate.mjs`, grant SQL in `scripts/database/`
  and `db/schema/*.sql`. Candidate checks depend on the evidence schema and checklist.
- `scripts/test-cloud.mjs`, the checks under `tests/cloud/` and their Vitest
  configuration determine whether the deployed world passes verification. The
  checks also exercise the manifest, resources and deploy settings in `worlds/fixture/`.

When a deploy step starts another process or reads a new data file, add that
input to `scripts/ci/deploy-digest.mjs`. Static imports are discovered by esbuild.

The release comparison keeps the digest. A changed digest stages a new toolchain
and a generator embedding that archive. The first comparison with a release that
lacks the digest also stages both once. After that, changes confined to unrelated
workflows, tests or documentation leave the digest unchanged and skip publication
when the package contents are otherwise identical.
