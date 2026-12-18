# Releasing

## Release candidates

Receipts and immutable candidates are built for releases and nightly only.

Cut one with **Actions → Quality → Run workflow** on `main`, which uploads `quality-evidence`. Cutting one deploys nothing; **Guarded release**, dispatched by hand, deploys the fixture world's pin ([Deploying a world](infrastructure.md#deploying-a-world)).

## npm packages

The **Client release** workflow (`.github/workflows/client-release.yml`) publishes
`@clockgrove/client`, `@clockgrove/world-toolchain` and `create-clockgrove-world`.
Only staged tarballs go to npm. The world packages keep their workspace manifests private.

### Cut a release

1. Raise the affected package's stable semantic version in its `packages/<directory>/package.json`
   in the same pull request as the change. Raise the generator too when updating its bundled
   toolchain. Before 1.0 a breaking change raises the minor version.
2. Review the **Quality** checks share's `npm publish --dry-run` output for each staged
   name, version and file list. To reproduce locally, run
   `node scripts/ci/npm-release.mjs dry-run "$(mktemp -d)"`.
3. Merge to `main`. Each push starts **Client release**. The build compares package versions
   against npm and skips versions already released or behind the registry. When nothing
   advances, there is no deployment to approve. For recovery, use **Actions → Client release
   → Run workflow** on `main` to repeat the comparison.
4. Inspect the build's `release-tarballs` artifact and SHA-256 sidecars before approving
   the `npm-release` deployment. The publish job checks archive identity, digests and registry
   versions again, then runs `npm publish` with `--provenance --access public` using the job's
   OIDC identity. Check each package page on npm for the version and provenance linking
   to the workflow run and commit.

The toolchain goes out before the generator. When both advance together, the generator
embeds the same toolchain bytes that CI publishes. A generator-only release downloads the
exact toolchain version from npm so [generated lockfiles](../../packages/create-clockgrove-world/docs/scaffolding.md)
retain the registry archive's integrity digest.

### One-time setup

Restrict the GitHub `npm-release` environment to `main` and require owner approval.
Only the publish job has `id-token: write`. Keep npm tokens out of GitHub.

Configure trusted publishing separately for each package **before approving a release**.
The npm CLI requires the package to exist first (`npm help trust`). If a name is new,
the owner must first register it on npm using a lower bootstrap version, such as `0.0.0`,
under a separate tag. That registration lacks workflow provenance. Reserve the actual
release version for CI. The client has already been bootstrapped.

With package write access, two-factor authentication and npm 11.15 or later, run the
corresponding command for each package that still needs trust configured.

```sh
npm login --auth-type=web
npm trust github @clockgrove/client --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github @clockgrove/world-toolchain --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
npm trust github create-clockgrove-world --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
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

`pnpm --filter @clockgrove/world-toolchain release:pack -- <directory>` stages a self-contained
`@clockgrove/world-toolchain` tarball and SHA-256 sidecar. Its source workspace stays private,
as do engine workspaces. The packed manifest records the source commit. The
[distribution contract](../../packages/world-toolchain/docs/distribution.md) defines its surface.
Registry publishing belongs to release operations; this command only creates an artifact.
