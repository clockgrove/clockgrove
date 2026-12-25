# @clockgrove/world-pack-sdk

Provider-neutral validation and build of world packs. It depends only on `@clockgrove/contracts` and
`@clockgrove/domain`, with no I/O. Hashing and canonical encoding come through ports:

```ts
interface WorldPackPorts {
  canonicalBytes(value: unknown): Uint8Array;
  sha256(bytes: Uint8Array): Promise<string>; // lowercase hexadecimal
  readonly commandCatalog?: readonly { type: string; version: number }[];
  readonly limits?: Partial<WorldPackLimits>;
}
```

`buildWorldPack(source, ports)` and `validateWorldPack(source, ports)` are total: every refusal,
hostile data too, returns `{ ok: false, error: { code, path, message } }`.
`buildWorldPack` validates the pack's source; `pack build` and a world's birth check the seeded world.

[word-budget]: # (91)

## Subsystem contracts

Each subsystem's contract is a file in [docs](docs/), named by subject.

[word-budget]: # (14)

## Not done here

This package does not install packs, create worlds or apply migrations. Genesis is
`seedGenesis` in `@clockgrove/simulator`. Runtime provisioning builds the pack here, runs genesis
and records the installation
([Durable world provisioning and readiness](../../docs/runbooks/runtime.md#durable-world-provisioning-and-readiness)).

[word-budget]: # (37)
