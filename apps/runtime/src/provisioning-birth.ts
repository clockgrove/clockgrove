// A pack's world birth, as the application's genesis port returns it, from the pack toolchain alone
// (SDK, simulator, kernel). The Workflow seeds a world with it, and the deploy's checks and local
// worlds read a pack's birth through it without loading the runtime's Workflows.
import type {
  GenesisBirth,
  ProvisioningArtifact,
  ProvisioningResourceKind,
  WorldGenesisPort,
} from "@clockgrove/application";
import { sha256Hex } from "@clockgrove/kernel";
import { createSimulatorPackPorts, seedGenesis } from "@clockgrove/simulator";
import {
  type ResourceEntry,
  validateWorldPack,
  type WorldPackLimits,
} from "@clockgrove/world-pack-sdk";

import { checkedOpening, unpackSource } from "./provisioning-opening.js";

/**
 * Seeds a pack's world birth, as the application's genesis port returns it. `packLimits` are the world
 * owner's raises of the pack size limits; the artifact must have been built with the same raises.
 */
export async function seedProvisioningBirth(
  artifact: ProvisioningArtifact,
  input: unknown,
  packLimits?: Partial<WorldPackLimits>,
): ReturnType<WorldGenesisPort["seed"]> {
  const { source, openingBytes } = unpackSource(input);
  const hashPorts = {
    sha256: async (bytes: Uint8Array) => sha256Hex(bytes),
    ...(packLimits === undefined ? {} : { packLimits }),
  };
  const seeded = await seedGenesis({ artifact, source }, hashPorts);
  if (!seeded.ok) {
    const { code, path, message } = seeded.error;
    return {
      ok: false,
      refusal: { code, path, message },
      ...(seeded.defect === true ? { defect: true } : {}),
    };
  }
  const validated = await validateWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!validated.ok) throw new Error(`pack validation failed: ${validated.error.code}`);
  const pack = validated.value;
  // Both simulator and SDK validation have accepted this exact resource inventory.
  const { resources } = source as {
    readonly resources: Readonly<Record<string, Uint8Array>>;
  };
  const { bundle } = seeded.value;
  const openingRun = checkedOpening(openingBytes, pack.openingRun?.durationMs, bundle);
  if (openingRun === null)
    return {
      ok: false,
      refusal: {
        code: "MALFORMED_INPUT",
        path: "opening-run.json",
        message: "missing, unexpected or invalid opening record for this genesis",
      },
    };
  const kinds: readonly (readonly [ProvisioningResourceKind, readonly ResourceEntry[]])[] = [
    ["archetypes", pack.archetypes],
    ["traits", pack.traits],
    ["actors", pack.actors],
    ["policies", pack.policies],
    ["cognitiveSeeds", pack.cognitiveSeeds],
    ["spaces", pack.spaces],
    ["rules", pack.ruleEntries],
  ];
  const birth: GenesisBirth = {
    artifact,
    world: bundle.world,
    spaces: pack.spaces.map((space) => ({ spaceId: space.id, frameId: space.frame.frameId })),
    clock: pack.clockPolicy,
    cognitiveSeeds: pack.cognitiveSeeds,
    authoringDeclarations: {
      ...(openingRun === undefined ? {} : { openingRun }),
      assets: pack.assets,
      ...(pack.cueBindings ? { cueBindings: pack.cueBindings } : {}),
      components: pack.components,
      ...(pack.materialClasses ? { materialClasses: pack.materialClasses } : {}),
      ...(pack.facts ? { facts: pack.facts } : {}),
    },
    resources: kinds.flatMap(([kind, entries]) =>
      entries.map((entry) => {
        const bytes = resources[entry.path];
        if (bytes === undefined) throw new Error(`pack source lacks ${entry.path}`);
        return {
          kind,
          id: entry.id,
          version: entry.version,
          path: entry.path,
          sha256: entry.sha256,
          bytes,
        };
      }),
    ),
    genesisCommandId: bundle.genesisCommandId,
    seedCommands: bundle.seedCommands,
    events: bundle.events,
    schedules: bundle.schedules,
    state: bundle.state,
    randomState: bundle.randomState,
    expectedSeedProjectionHash: pack.expectedSeedProjectionHash,
  };
  return { ok: true, birth };
}
