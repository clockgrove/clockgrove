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

## Subsystem contracts

- [Source and compatibility](docs/source-and-compatibility.md): source shape, resource encoding, compatibility and the manifest schema version.
- [Ecology envelopes](docs/ecology-envelopes.md): pack bounds for the eight ecology measures.
- [Visitor policy](docs/visitors.md)
- [Game subjects](docs/game-subjects.md)
- [Plain facts](docs/facts.md): facts vocabulary, `manifest.facts`, build proposals.
- [World generators](docs/world-generators.md): parts, joins and requirements a pack makes worlds from.
- [Collections](docs/collections.md): spaces, rules, capabilities and seed commands.
- [Migrations](docs/migrations.md): migration documents, chain rules and planning.
- [Hashing and output](docs/hashing-and-output.md): hash inputs and the immutable build output.
- [Refusal codes](docs/refusal-codes.md): stable refusal codes.
- [Fixtures](docs/fixtures.md): pack fixtures and the Node/workerd differential.
- [Decision points](docs/decision-points.md)

## Not done here

This package does not install packs, create worlds or apply migrations. Genesis is
`seedGenesis` in `@clockgrove/simulator`. Runtime provisioning builds the pack here, runs genesis
and records the installation
([Durable world provisioning and readiness](../../docs/runbooks/runtime.md#durable-world-provisioning-and-readiness)).

[word-budget]: # (225)
