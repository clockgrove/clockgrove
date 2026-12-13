# World toolchain

A versioned, self-contained distribution of Clockgrove's brief validator, pack builder and web
graybox template for downstream world repositories. Engine workspaces stay private.
The source workspace is private too; its release command stages the publishable package.

```sh
pnpm --filter @clockgrove/world-toolchain release:pack -- /path/to/output
npm install /path/to/output/clockgrove-world-toolchain-0.1.0.tgz
node node_modules/@clockgrove/world-toolchain/bin/clockgrove.mjs brief check --brief world-brief.yaml
node node_modules/@clockgrove/world-toolchain/bin/clockgrove.mjs pack from-brief --brief world-brief.yaml --out pack
node node_modules/@clockgrove/world-toolchain/bin/clockgrove.mjs pack build --pack pack --out artifact.json
node node_modules/@clockgrove/world-toolchain/bin/web.mjs --pack pack --artifact artifact.json --out web --test
```

The packed package requires Node.js 24.21.0 or newer and has no runtime npm dependencies.
Serve browser output with a static server. `--test` includes the template's quest and feedback
harness; omit it for normal output. No browser is downloaded or launched by this package.

## Subsystem contracts

- [Distribution contract](docs/distribution.md)
