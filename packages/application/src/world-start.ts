import type { ScheduleQueue, WorldScheduledPayload } from "@clockgrove/kernel";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";

import { type CanonicalNode, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import type { JournalExecuteRequest } from "./journal.js";
import { encodePartitionCognition, encodePartitionState, plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { BirthPartition, BirthState, DecodeResource } from "./world-birth.js";
import {
  reconstructBirthState,
  reconstructSeedProjectionHash,
  seedProjectionHash,
  splitBirthState,
} from "./world-birth.js";
import { projectGenesis, type WorldGraphBatch } from "./world-graph.js";
import { WorldProvisioningRefusedError } from "./world-provisioning-errors.js";
import { lifecycleEventId, worldBornRequest } from "./world-provisioning-journal.js";
import type { GenesisBirth, LiveHandoff, ProvisionedWorld } from "./world-provisioning-ports.js";

// Many worlds from one stored pack (issue 2164). The pack is seeded once; each world is that birth
// under other IDs, so it needs no seeding and no copy of what the pack already stores.

/** The form of the IDs a genesis mints (`createDeterministicIdSource`). A pack may write text like it. */
const MINTED = /\b(?:command|event|partition|schedule|tenant|timeline|world)id_[0-9a-f]{16}\b/gu;

/** A pack's birth as it is stored once: its rows, and the IDs a world born from it replaces. */
export interface SharedBirth {
  readonly birth: BirthState;
  readonly tenantId: string;
  readonly minted: readonly string[];
}

/** A seeded pack, ready for any number of births. */
export interface PackBirth {
  readonly genesis: GenesisBirth;
  readonly shared: SharedBirth;
  /** The birth's placement in the world graph, citing `genesisEventId`. */
  readonly graph: WorldGraphBatch;
  readonly genesisEventId: string;
  /** The JSON text of everything that names a minted ID. */
  readonly text: string;
}

/** The IDs a genesis minted, read from the fields that hold them, never found by their form. */
function mintedIds(genesis: GenesisBirth): string[] {
  const events = genesis.events as readonly { readonly eventId: string }[];
  const schedules = genesis.schedules as ScheduleQueue<WorldScheduledPayload>;
  const ids = new Set([
    ...Object.values(genesis.world),
    genesis.genesisCommandId,
    ...genesis.seedCommands.map(({ commandId }) => commandId),
    ...events.map(({ eventId }) => eventId),
    ...schedules.flatMap(({ id, supersedes }) => (supersedes ? [id, supersedes] : [id])),
  ]);
  for (const id of ids)
    if (id.match(MINTED)?.[0] !== id) throw new TypeError(`${id} is not an ID a genesis mints`);
  return [...ids].sort();
}

/**
 * Replaces the minted IDs in a JSON text by those of the world `birthKey` names. The new IDs sort as
 * the old ones do, so a queue or list ordered by ID keeps its order. Stored worlds are read back
 * through this function: a change to it needs an upgrade of theirs.
 */
export function renameBirth(
  shared: Pick<SharedBirth, "minted" | "tenantId">,
  tenantId: string,
  birthKey: string,
): (json: string) => string {
  const renamed = new Map<string, string>();
  for (const [prefix, ids] of Map.groupBy(shared.minted, (id) => id.slice(0, -16))) {
    const fresh = ids.map((id) => sha256Hex(canonicalBytes([birthKey, id])).slice(0, 16)).sort();
    for (const [index, id] of [...ids].sort().entries())
      renamed.set(id, `${prefix}${fresh[index]}`);
  }
  renamed.set(shared.tenantId, JSON.stringify(tenantId).slice(1, -1));
  return (json) => json.replace(MINTED, (id) => renamed.get(id) ?? id);
}

/** Prepares a seeded birth for `startWorld`, refusing one its stored rows would not reproduce. */
export function preparePackBirth(genesis: GenesisBirth, decode: DecodeResource): PackBirth {
  const birth = splitBirthState({
    ...genesis,
    cognitiveSeeds: genesis.cognitiveSeeds.map(({ id, version, sha256 }) => ({
      seedId: id,
      seedVersion: version,
      sha256,
    })),
    partitions: partitionsOf(genesis),
    seedProjectionHash: genesis.expectedSeedProjectionHash,
  });
  const seeds = genesis.resources
    .filter(({ kind }) => kind === "cognitiveSeeds")
    .map(({ id, version, ...rest }) => ({ seedId: id, seedVersion: version, ...rest }));
  if (reconstructSeedProjectionHash(birth, seeds, decode) !== genesis.expectedSeedProjectionHash)
    throw new WorldProvisioningRefusedError(
      "PROJECTION_MISMATCH",
      "birth",
      "the stored birth does not reproduce the pack's seed projection",
    );
  const { world, genesisCommandId, seedCommands, events, schedules } = genesis;
  // Scripted cognition is the pack's own text, which replay reads from its shared resource: no part
  // of it is ever renamed, so `startWorld` takes it from the genesis.
  const { scriptedCognition: _verbatim, ...state } = genesis.state;
  const text = JSON.stringify({
    world,
    genesisCommandId,
    seedCommands,
    nodes: encodeCanonicalNode({ events, schedules, state }),
    header: { statePartitionId: birth.statePartitionId, scalars: birth.scalars },
  });
  // The graph cites one event, the genesis. Its ID is the one the birth's own journal gives it.
  const genesisEventId = lifecycleEventId(genesisCommandId);
  const graph = projectGenesis(reconstructBirthState(birth, seeds, decode), {
    eventId: genesisEventId,
    simulationTime: genesis.clock.epoch,
  });
  const minted = mintedIds(genesis);
  const cited = JSON.stringify(graph).replaceAll(genesisEventId, "").match(MINTED);
  if (cited?.some((id) => minted.includes(id)))
    throw new TypeError("the birth's graph names a minted ID besides its genesis event");
  return {
    genesis,
    shared: { birth, tenantId: world.tenantId, minted },
    graph,
    genesisEventId,
    text,
  };
}

function partitionsOf(genesis: GenesisBirth): BirthPartition[] {
  return genesis.spaces.map((space) => ({
    ...space,
    partitionId: `${genesis.world.partitionId}:${space.spaceId}`,
    streamId: `${genesis.world.partitionId}:${space.spaceId}:stream`,
  }));
}

function firstOf(genesis: GenesisBirth): [BirthPartition, BirthPartition[]] {
  const partitions = partitionsOf(genesis);
  const [first] = partitions;
  if (first === undefined)
    throw new WorldProvisioningRefusedError(
      "NO_SPACES",
      "pack.spaces",
      "the pack declares no space",
    );
  return [first, partitions];
}

/** Whose world it is, for the operator's limit and for the idle time it is allowed. */
export interface WorldKeeper {
  readonly personId: string;
  readonly guest: boolean;
}

export interface StartWorldRequest {
  readonly authorization: RuntimeAuthorizationContext;
  /** Names this start: repeated, it answers with the same world. */
  readonly caseId: string;
  readonly keeper: WorldKeeper;
  readonly pack: PackBirth;
}

/** Everything one birth stores. */
export interface WorldStart extends Omit<StartWorldRequest, "pack"> {
  readonly pack: PackBirth;
  readonly requestHash: string;
  readonly birthKey: string;
  readonly installationId: string;
  readonly world: { readonly worldId: string; readonly timelineId: string };
  readonly partitions: readonly BirthPartition[];
  /** The world's own birth header; its other rows are the pack's shared ones. */
  readonly header: Pick<BirthState, "statePartitionId" | "scalars" | "seedProjectionHash">;
  readonly journal: JournalExecuteRequest;
  readonly live: LiveHandoff;
}

export type WorldStartRefusal = "WORLD_LIMIT_REACHED" | "WORLD_START_RULE_UNSET";

/** The operator's rule does not allow this person another world. The message is for the person. */
export class WorldStartRefusedError extends Error {
  constructor(readonly code: WorldStartRefusal) {
    super(
      code === "WORLD_LIMIT_REACHED"
        ? "You already keep as many worlds as this town allows one person."
        : "This town's operator has not said how many worlds one person may keep, so none can start.",
    );
    this.name = "WorldStartRefusedError";
  }
}

/** The operator's rule for the worlds people keep. Idle days left out are 14 for a guest, else 365. */
export interface WorldStartRule {
  readonly worldsPerPerson: number;
  readonly guestIdleDays?: number;
  readonly personIdleDays?: number;
}

export interface KeptWorldStore {
  /** Commits a whole birth, or answers with the world an earlier start of the same case made. */
  start(input: WorldStart): Promise<ProvisionedWorld>;
  /** Sets the tenant's rule; only an owner of the town world `worldId` may. */
  configure(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    rule: WorldStartRule,
  ): Promise<void>;
  /** A player read or acted. `waiting`: a game there now waits on a player, so it never expires. */
  markPlayed(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    waiting: boolean,
  ): Promise<boolean>;
}

/**
 * Starts one person's own world from a pack: the same first state and events as `provisionWorld`
 * gives that pack, under IDs of its own that derive from the tenant and the case.
 */
export function startWorld(
  request: StartWorldRequest,
  store: Pick<KeptWorldStore, "start">,
): Promise<ProvisionedWorld> {
  const { authorization, caseId, keeper, pack } = request;
  const { tenantId } = authorization;
  const birthKey = sha256Hex(canonicalBytes({ kind: "clockgrove.world-birth", tenantId, caseId }));
  const own = JSON.parse(renameBirth(pack.shared, tenantId, birthKey)(pack.text)) as Pick<
    GenesisBirth,
    "world" | "genesisCommandId" | "seedCommands"
  > & {
    readonly nodes: CanonicalNode;
    readonly header: Pick<BirthState, "statePartitionId" | "scalars">;
  };
  const renamed = plainValue(decodeCanonicalNode(own.nodes)) as Pick<
    GenesisBirth,
    "events" | "schedules" | "state"
  >;
  const { randomState, state } = pack.genesis;
  const { scriptedCognition } = state;
  const seeded = {
    ...renamed,
    state: { ...renamed.state, ...(scriptedCognition === undefined ? {} : { scriptedCognition }) },
  };
  const projection = seedProjectionHash({ ...seeded, randomState });
  const birth: GenesisBirth = {
    ...pack.genesis,
    ...seeded,
    world: own.world,
    genesisCommandId: own.genesisCommandId,
    seedCommands: own.seedCommands,
    expectedSeedProjectionHash: projection,
  };
  const [partition, partitions] = firstOf(birth);
  const installationId = `installation:${caseId}`;
  const cognition = encodePartitionCognition(birth.state);
  return store.start({
    ...request,
    requestHash: sha256Hex(
      canonicalBytes({
        kind: "clockgrove.world-start-request",
        version: 1,
        tenantId,
        keeper,
        artifact: pack.genesis.artifact,
      }),
    ),
    birthKey,
    installationId,
    world: { worldId: birth.world.worldId, timelineId: birth.world.timelineId },
    partitions,
    header: { ...own.header, seedProjectionHash: projection },
    journal: worldBornRequest(authorization, birth, partitions, caseId, partition, installationId),
    live: {
      partition,
      state: encodePartitionState({
        state: birth.state,
        schedules: birth.schedules as ScheduleQueue<WorldScheduledPayload>,
        randomState,
      }),
      ...(cognition === undefined ? {} : { cognition }),
    },
  });
}
