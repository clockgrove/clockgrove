# @clockgrove/world-pack-sdk

Provider-neutral validation and build of world packs. It depends only on `@clockgrove/contracts` and
`@clockgrove/domain` and performs no I/O. Hashing and canonical encoding come in through ports:

```ts
interface WorldPackPorts {
  canonicalBytes(value: unknown): Uint8Array;
  sha256(bytes: Uint8Array): Promise<string>; // lowercase hexadecimal
  readonly commandCatalog?: readonly { type: string; version: number }[];
  readonly limits?: Partial<WorldPackLimits>;
}
```

`buildWorldPack(source, ports)` and `validateWorldPack(source, ports)` are total. Every refusal,
including hostile data, returns `{ ok: false, error: { code, path, message } }`; no exception
escapes.

## Subsystem contracts

- [Source and compatibility](docs/source-and-compatibility.md): source shape, resource encoding, compatibility rules and the one manifest schema version.
- [Ecology envelopes](docs/ecology-envelopes.md): pack bounds for the eight ecology measures.
- [Visitor policy](docs/visitors.md)
- [Plain facts](docs/facts.md): the facts vocabulary, `manifest.facts` and build proposals.
- [World generators](docs/world-generators.md): parts, joins and requirements a pack makes worlds from.
- [Collections](docs/collections.md): spaces, rules, capabilities and seed commands.
- [Migrations](docs/migrations.md): migration documents, chain rules and planning.
- [Hashing and output](docs/hashing-and-output.md): hash inputs and the immutable build output.
- [Refusal codes](docs/refusal-codes.md): the stable refusal codes.
- [Fixtures](docs/fixtures.md): pack fixtures and the Node/workerd differential.
- [Decision points](docs/decision-points.md)

## Not done here

This package does not install packs, create worlds or apply migrations. Genesis is
`seedGenesis` in `@clockgrove/simulator`. The runtime's world provisioning builds the pack with this
package, runs genesis and records the installation
([Durable world provisioning and readiness](../../docs/runbooks/runtime.md#durable-world-provisioning-and-readiness)).
