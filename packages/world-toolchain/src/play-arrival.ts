import { openingRecord } from "../../application/src/opening-cognition.js";
import type { WorldBehaviorPack } from "../../domain/src/index.js";
import { BRIEF_DECISION_INTERVAL_MS } from "../../simulator/cli/brief-pack.js";
import type { SdkSource } from "../../simulator/cli/pack-source.js";
import { ports } from "../../simulator/cli/ports.js";
import {
  pinnedArchetypes,
  type SeedGenesisValue,
  seededPack,
} from "../../simulator/src/genesis.js";
import { recordOpening } from "../../simulator/src/opening-run.js";
import type { Position } from "./play-world.js";

// A visitor command still needs the pack identity and archetypes. Genesis schedules
// no decisions for this pack. Use the brief's neutral rates and interval.
export function passivePack(seed: SeedGenesisValue): WorldBehaviorPack {
  const pack = seededPack(seed)!;
  return {
    schemaVersion: 1,
    packId: pack.id,
    packVersion: pack.version,
    contentHash: seed.bundle.artifact.contentHash,
    archetypes: pinnedArchetypes(pack),
    policy: {
      schemaVersion: 1,
      version: pack.version,
      decisionIntervalMs: BRIEF_DECISION_INTERVAL_MS,
      hungerPerInterval: 0,
      wetnessPerInterval: 0,
      dryingPerInterval: 0,
      hungerWeight: 0,
      shelterWeight: 0,
    },
  };
}

export async function arrival(
  source: SdkSource,
  seed: SeedGenesisValue,
): Promise<Pick<Position, "document" | "rules"> | undefined> {
  if (!seededPack(seed)?.openingRun) return;
  const result = await recordOpening(source, seed, ports);
  if (!result.ok) throw new Error(result.error.message);
  const { run, resume } = openingRecord(new TextDecoder().decode(result.value));
  return {
    document: {
      state: run.finalState,
      randomState: resume.randomState,
      schedules: resume.schedules as Position["document"]["schedules"],
    },
    rules: {
      sequence: BigInt(run.events.length),
      cooldowns: resume.cooldowns as NonNullable<Position["rules"]>["cooldowns"],
      ...(resume.carried ? { depth: resume.carried as { at: bigint; depth: number } } : {}),
    },
  };
}
