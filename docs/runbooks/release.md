# Releasing `@clockgrove/client`

`@clockgrove/client` is the one Clockgrove package published to npm (owner decision, 2026-12-02, issue 668: the SDK first, one package, contracts private). Every other workspace package stays `private`. The package carries the client SDK and the client-facing protocol compiled in (`packages/contracts/src/client.ts`), with no dependencies; see the [client README](../../packages/client/README.md#published-package).

The `Client release` workflow (`.github/workflows/client-release.yml`) publishes it from CI with npm trusted publishing: no npm token is stored anywhere, and each version carries npm provenance naming the workflow run and commit.

## What a release runs

The workflow is started by hand (`workflow_dispatch`) on `main`.

1. **build** packs the tarball once (`node packages/client/release/pack.mjs <dir>`, which writes `clockgrove-client-<version>.tgz` and its `.sha256`), then:
   - `node packages/client/release/verify.mjs <tarball>` checks the checksum and the contents (built JavaScript and declarations, README, MIT licence, a manifest with `repository`, `homepage`, `bugs` and `engines` and no dependencies or scripts; no test file, source, engine contract, `workspace:` reference or build path), installs the tarball into an empty project outside the workspace and type-checks and runs a small client against it;
   - `node packages/client/release/check.mjs <tarball>` refuses a version that is already on npm, a tarball of any other package, and any other workspace package that is not `private`.

   It uploads the tarball and checksum as the `client-tarball` artifact.
2. **publish** runs in the `npm-release` environment, which only `main` may use and which waits for the owner's approval. Every release waits there until the owner approves it. It then checks the downloaded tarball against its checksum, runs the release check again, and runs `npm publish <tarball> --provenance --access public` with `id-token: write` and no `NODE_AUTH_TOKEN`, so npm authenticates the run by its OIDC identity.

The same commands run locally, and `packages/client/test/package.journey.contract.test.ts` runs them on every pull request: `pnpm --filter @clockgrove/client run release:pack`, then `release:verify` and `release:check` on the tarball it prints. `npm publish` or `pnpm publish` in `packages/client` itself is refused by its `prepublishOnly` hook: the package is published only from the packed tarball.

## Cut a release

1. Open a pull request that sets the new `version` in `packages/client/package.json` (semver; before 1.0 a breaking change raises the minor version) and merge it.
2. In GitHub, run **Actions → Client release → Run workflow** on `main`.
3. Approve the `npm-release` deployment when the build job has passed.
4. Check `https://www.npmjs.com/package/@clockgrove/client` shows the version with its provenance.

A version already on npm is refused before the approval, so a release is cut again only with a new version.

## One-time setup

npm trusts a workflow only for a package that already exists, so the first version (0.1.0) is published by hand, once, by the owner. The owner does this after the workflow change is merged.

1. Run the **Client release** workflow on `main`. When its build job has passed, download the `client-tarball` artifact and reject the `npm-release` deployment: that first publish cannot use OIDC yet.
2. Check the artifact: `sha256sum --check clockgrove-client-0.1.0.tgz.sha256`.
3. Log in with the owner's web login, which has publish rights on the `@clockgrove` scope, and publish the verified tarball:

   ```sh
   npm login --auth-type=web
   npm publish clockgrove-client-0.1.0.tgz --access public
   ```

   This first version has no provenance; every later one does.
4. Trust the release workflow to publish, so later versions need no login. This needs npm 11.15 or later (`npm help trust`):

   ```sh
   npm trust github @clockgrove/client --repo clockgrove/clockgrove --file client-release.yml --env npm-release --allow-publish
   ```

   On npmjs.com, the package's **Settings → Trusted publishing** then lists the GitHub Actions publisher with that repository, workflow and environment. Under **Publishing access**, choose "Require two-factor authentication and disallow tokens", so only the trusted workflow can publish.
5. Log out, so no credential stays on the machine:

   ```sh
   npm logout
   ```

From then on, every release is the [Cut a release](#cut-a-release) steps above.
