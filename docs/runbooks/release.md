# Releasing

## Release candidates

Receipts and immutable candidates are built for releases and nightly only.

Cut one with **Actions → Quality → Run workflow** on `main`, which uploads `quality-evidence`. Cutting a candidate deploys nothing. **Guarded release** is dispatched by hand with `environment`, `candidate` (the commit `worlds/fixture` is pinned to), `quality_run_id` (its dispatched Quality run) and `artifact_id` (that run's `quality-evidence` artifact). It deploys the fixture world to a declared environment with one required reviewer (`scripts/ci/world-release.mjs`); see [Deploying a world](infrastructure.md#deploying-a-world).

## The `@clockgrove/client` package

`@clockgrove/client` bundles the client-facing protocol (`packages/contracts/src/client.ts`) without dependencies; see the [client README](../../packages/client/README.md#published-package). Engine workspaces stay private; the [world toolchain](#world-toolchain) stages a separate public artifact.

The `Client release` workflow (`.github/workflows/client-release.yml`) publishes it with npm trusted publishing. No npm token is stored anywhere. Each version carries npm provenance naming the workflow run and commit.

### What a release runs

Start it manually (`workflow_dispatch`) on `main`.

1. **build** packs the tarball once with `node packages/client/release/pack.mjs <dir>`, which writes `clockgrove-client-<version>.tgz` and its `.sha256`. Then:
   - `node packages/client/release/verify.mjs <tarball>` checks the checksum and the contents. It requires built JavaScript and declarations, README, MIT licence, and a manifest with `repository`, `homepage`, `bugs` and `engines` and no dependencies or scripts. It refuses test files, sources, engine contracts, `workspace:` references and build paths. It installs the tarball outside the workspace, then type-checks and runs a small client against it.
   - `node packages/client/release/check.mjs <tarball>` refuses a version already on npm, a tarball of any other package, and any other workspace package that is not `private`.

   It uploads the tarball and checksum as the `client-tarball` artifact.
2. **publish** runs in the `npm-release` environment, which only `main` may use and which waits for the owner's approval. It checks the downloaded tarball against its checksum and runs the release check again. Then it runs `npm publish <tarball> --provenance --access public` with `id-token: write` and no `NODE_AUTH_TOKEN`, so npm authenticates the run by its OIDC identity.

The same commands run locally: `pnpm --filter @clockgrove/client run release:pack`, then `release:verify` and `release:check` on the tarball it prints. `packages/client/test/package.journey.contract.test.ts` runs them on every pull request. `npm publish` or `pnpm publish` inside `packages/client` is refused by its `prepublishOnly` hook.

### Cut a release

1. Open a pull request that sets the `version` in `packages/client/package.json` and merge it. Use semver; before 1.0 a breaking change raises the minor version.
2. In GitHub, run **Actions → Client release → Run workflow** on `main`.
3. Approve the `npm-release` deployment once the build job has passed.
4. Check that `https://www.npmjs.com/package/@clockgrove/client` shows the version with its provenance.

Existing npm versions are refused.

### One-time setup

npm requires an existing package; the owner publishes version 0.1.0 manually once.

1. Run the **Client release** workflow on `main`. When its build job has passed, download the `client-tarball` artifact and reject the `npm-release` deployment.
2. Check the artifact: `sha256sum --check clockgrove-client-0.1.0.tgz.sha256`.
3. Log in with the owner's web login, which has publish rights on the `@clockgrove` scope, and publish the verified tarball. This first version has no provenance.

   ```sh
   npm login --auth-type=web
   npm publish clockgrove-client-0.1.0.tgz --access public
   ```

4. Trust the release workflow to publish. This needs npm 11.15 or later (`npm help trust`):

   ```sh
   npm trust github @clockgrove/client --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
   ```

   On npmjs.com, the package's **Settings → Trusted publishing** then lists that repository, workflow and environment. Under **Publishing access**, choose "Require two-factor authentication and disallow tokens", so only the trusted workflow can publish.
5. Remove the local credential:

   ```sh
   npm logout
   ```

After that, every release follows [Cut a release](#cut-a-release).

## World toolchain

`pnpm --filter @clockgrove/world-toolchain release:pack -- <directory>` stages a self-contained
`@clockgrove/world-toolchain` tarball and SHA-256 sidecar. Its source workspace stays private,
as do engine workspaces. The packed manifest records the source commit. The
[distribution contract](../../packages/world-toolchain/docs/distribution.md) defines its surface.
Registry publishing belongs to release operations; this command only creates an artifact.
