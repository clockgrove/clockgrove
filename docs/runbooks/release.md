# Releasing

## Release candidates

Receipts, the evidence manifest and the immutable candidate are built for a release candidate and nightly, never for a pull request.

To cut one, run **Actions → Quality → Run workflow** on `main`; it uploads `quality-evidence`. **Guarded release** deploys only such a run: to `development` automatically, to `staging` when dispatched ([infrastructure](infrastructure.md)).

## The `@clockgrove/client` package

`@clockgrove/client` is the client SDK published to npm. Engine workspace packages stay `private`. The world toolchain also stages a publishable distribution; see [World toolchain](#world-toolchain). It carries the client SDK with the client-facing protocol (`packages/contracts/src/client.ts`) compiled in, and has no dependencies; see the [client README](../../packages/client/README.md#published-package).

The `Client release` workflow (`.github/workflows/client-release.yml`) publishes it with npm trusted publishing. No npm token is stored anywhere. Each version carries npm provenance naming the workflow run and commit.

### What a release runs

The workflow is started by hand (`workflow_dispatch`) and runs only on `main`.

1. **build** packs the tarball once with `node packages/client/release/pack.mjs <dir>`, which writes `clockgrove-client-<version>.tgz` and its `.sha256`. Then:
   - `node packages/client/release/verify.mjs <tarball>` checks the checksum and the contents. It requires built JavaScript and declarations, README, MIT licence, and a manifest with `repository`, `homepage`, `bugs` and `engines` and no dependencies or scripts. It refuses test files, sources, engine contracts, `workspace:` references and build paths. It installs the tarball into an empty project outside the workspace, then type-checks and runs a small client against it.
   - `node packages/client/release/check.mjs <tarball>` refuses a version already on npm, a tarball of any other package, and any other workspace package that is not `private`.

   It uploads the tarball and checksum as the `client-tarball` artifact.
2. **publish** runs in the `npm-release` environment, which only `main` may use and which waits for the owner's approval. It checks the downloaded tarball against its checksum and runs the release check again. Then it runs `npm publish <tarball> --provenance --access public` with `id-token: write` and no `NODE_AUTH_TOKEN`, so npm authenticates the run by its OIDC identity.

The same commands run locally: `pnpm --filter @clockgrove/client run release:pack`, then `release:verify` and `release:check` on the tarball it prints. `packages/client/test/package.journey.contract.test.ts` runs them on every pull request. `npm publish` or `pnpm publish` inside `packages/client` is refused by its `prepublishOnly` hook.

### Cut a release

1. Open a pull request that sets the new `version` in `packages/client/package.json` and merge it. Use semver; before 1.0 a breaking change raises the minor version.
2. In GitHub, run **Actions → Client release → Run workflow** on `main`.
3. Approve the `npm-release` deployment once the build job has passed.
4. Check that `https://www.npmjs.com/package/@clockgrove/client` shows the version with its provenance.

A version already on npm is refused before the approval, so each release needs a new version.

### One-time setup

npm trusts a workflow only for a package that already exists. So the owner publishes the first version (0.1.0) by hand, once.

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
5. Log out, so no credential stays on the machine:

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
