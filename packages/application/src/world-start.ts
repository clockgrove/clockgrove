import type { HoldingDeclaration, WorldBehaviorPolicy } from "@clockgrove/domain";
import type { ScheduleQueue, WorldScheduledPayload } from "@clockgrove/kernel";
import {
  canonicalBytes,
  DWELL_SCHEDULE_KIND,
  jumpNamedRandomStream,
  restoreNamedRandomState,
  serializeNamedRandomState,
  sha256Hex,
} from "@clockgrove/kernel";

import { type CanonicalNode, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import type { JournalExecuteRequest } from "./journal.js";
import { openingEvidence, openingRecord } from "./opening-cognition.js";
import { plainValue, worldStateHash } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type {
  BirthPartition,
  BirthState,
  DecodeResource,
  GenesisClockPolicy,
} from "./world-birth.js";
import {
  birthRandomState,
  randomStreamRows,
  reconstructBirthState,
  reconstructSeedProjectionHash,
  seedProjectionHash,
  splitBirthState,
} from "./world-birth.js";
import { projectGenesis, type WorldGraphBatch } from "./world-graph.js";
import { liveHandoffs, placesPolicyOf } from "./world-places.js";
import { WorldProvisioningRefusedError } from "./world-provisioning-errors.js";
import { lifecycleEventId, worldBornRequest } from "./world-provisioning-journal.js";
import type {
  GenesisBirth,
  LiveHandoff,
  PackAuthoringDeclarations,
  ProvisionedWorld,
  ProvisioningArtifact,
  ProvisioningResource,
  StoredBirth,
} from "./world-provisioning-ports.js";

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
  readonly fixedPrivateSeed?: boolean;
  readonly decks?: readonly HoldingDeclaration[];
  readonly opening?: ReturnType<typeof openingRecord>;
  readonly genesis: GenesisBirth;
  readonly shared: SharedBirth;
  /** The birth's placement in the world graph, citing `genesisEventId`. */
  readonly graph: WorldGraphBatch;
  readonly genesisEventId: string;
  /** The pack's behavior policy, when it declares places. */
  readonly places?: WorldBehaviorPolicy;
  /** The JSON text of everything that names a minted ID. */
  readonly text: string;
}

/** The IDs a genesis minted, read from the fields that hold them, never found by their form. */
function mintedIds(genesis: GenesisBirth, arrival: GenesisBirth): string[] {
  const events = genesis.events as readonly { readonly eventId: string }[];
  const schedules = (
    arrival === genesis ? genesis.schedules : [...genesis.schedules, ...arrival.schedules]
  ) as ScheduleQueue<WorldScheduledPayload>;
  const ids = new Set([
    ...Object.values(genesis.world),
    genesis.genesisCommandId,
    ...genesis.seedCommands.map(({ commandId }) => commandId),
    ...events.map(({ eventId }) => eventId),
    // Dwell IDs are stable object-region keys, even across private births.
    ...schedules
      .filter(({ kind }) => kind !== DWELL_SCHEDULE_KIND)
      .flatMap(({ id, supersedes }) => (supersedes ? [id, supersedes] : [id])),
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
function checkedRows(genesis: GenesisBirth, decode: DecodeResource, opening = false) {
  const birth = splitBirthState({
    ...genesis,
    opening,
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
  return { birth, seeds };
}

/** Installation already checked this canonical document. Bind its continuation to the
 * recovered town before sharing it as the replay baseline of private worlds. */
function arrivalOf(genesis: GenesisBirth, record: ReturnType<typeof openingRecord>): GenesisBirth {
  const { artifact, run, resume, durationMs } = record;
  const state = run.finalState;
  if (
    artifact.contentHash !== genesis.artifact.contentHash ||
    run.startStateHash !== worldStateHash(genesis.state) ||
    run.finalStateHash !== worldStateHash(state) ||
    state.simulationTime !== genesis.state.simulationTime + durationMs ||
    state.tenantId !== genesis.world.tenantId ||
    state.worldId !== genesis.world.worldId ||
    state.timelineId !== genesis.world.timelineId ||
    state.partitionId !== genesis.world.partitionId
  )
    throw new WorldProvisioningRefusedError(
      "PROJECTION_MISMATCH",
      "openingRun",
      "opening does not match the stored birth",
    );
  const projection = { state, schedules: resume.schedules, randomState: resume.randomState };
  return { ...genesis, ...projection, expectedSeedProjectionHash: seedProjectionHash(projection) };
}

/** Keep the town at genesis. Only the shared private birth advances to arrival. */
export function preparePackBirth(genesis: GenesisBirth, decode: DecodeResource): PackBirth {
  const original = checkedRows(genesis, decode);
  const opening = genesis.authoringDeclarations?.openingRun;
  const record = opening === undefined ? undefined : openingRecord(opening);
  const arrival = record === undefined ? genesis : arrivalOf(genesis, record);
  const { birth, seeds } = arrival === genesis ? original : checkedRows(arrival, decode, true);
  const { world, genesisCommandId, seedCommands, events, schedules } = arrival;
  // Scripted cognition is the pack's own text, which replay reads from its shared resource: no part
  // of it is ever renamed, so `startWorld` takes it from the genesis.
  const { scriptedCognition: _verbatim, ...state } = arrival.state;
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
    simulationTime: opening === undefined ? genesis.clock.epoch : arrival.state.simulationTime,
  });
  const minted = mintedIds(genesis, arrival);
  const cited = JSON.stringify(graph).replaceAll(genesisEventId, "").match(MINTED);
  if (cited?.some((id) => minted.includes(id)))
    throw new TypeError("the birth's graph names a minted ID besides its genesis event");
  const policies = genesis.resources.filter(({ kind }) => kind === "policies");
  const places = placesPolicyOf(policies, decode);
  const visitors = policies.flatMap(({ bytes, path }) => {
    const policy = decode(bytes, path) as {
      type?: string;
      fixedPrivateSeed?: boolean;
      holdings?: readonly HoldingDeclaration[];
    } | null;
    return policy?.type === "clockgrove.visitor-policy" ? [policy] : [];
  });
  const decks = visitors.flatMap((policy) => policy.holdings ?? []);
  const fixedPrivateSeed = visitors.some((policy) => policy.fixedPrivateSeed);
  return {
    genesis,
    ...(fixedPrivateSeed && { fixedPrivateSeed }),
    ...(decks.length && { decks }),
    ...(places && { places }),
    ...(record && { opening: record }),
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

/** What a town stores of its own birth, and the pack it was born from. */
export interface StoredPackBirth {
  readonly birth: StoredBirth;
  readonly artifact: ProvisioningArtifact;
  readonly resources: readonly ProvisioningResource[];
  readonly authoringDeclarations?: PackAuthoringDeclarations;
  readonly timeline: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
  };
  readonly genesisCommandId: string;
  /** The payload of the town's `WorldGenesisCreated`. */
  readonly created: { readonly partitions: readonly { readonly spaceId: string }[] };
  /** The payloads of its `WorldSeedCommandApplied` events, in journal order. */
  readonly seeded: readonly (GenesisBirth["seedCommands"][number] & {
    readonly events: CanonicalNode;
  })[];
}

/** The birth of the pack a town runs, from what the town stored of its own: nothing is seeded again. */
export function storedPackBirth(stored: StoredPackBirth, decode: DecodeResource): PackBirth {
  const { birth, seedResources } = stored.birth;
  const frames = new Map(
    birth.spaceState.flatMap(({ kind, spaceId, key }) =>
      kind === "frame" ? [[spaceId, key] as const] : [],
    ),
  );
  return preparePackBirth(
    {
      artifact: stored.artifact,
      world: { ...stored.timeline, partitionId: birth.statePartitionId },
      spaces: stored.created.partitions.map(({ spaceId }) => {
        const frameId = frames.get(spaceId);
        if (frameId === undefined)
          throw new TypeError(`the stored birth has no frame of ${spaceId}`);
        return { spaceId, frameId };
      }),
      clock: decodeCanonicalNode(birth.clockPolicy) as GenesisClockPolicy,
      cognitiveSeeds: seedResources.map(({ seedId, seedVersion, path, sha256 }) => ({
        id: seedId,
        version: seedVersion,
        path,
        sha256,
      })),
      resources: stored.resources,
      ...(stored.authoringDeclarations && { authoringDeclarations: stored.authoringDeclarations }),
      genesisCommandId: stored.genesisCommandId,
      seedCommands: stored.seeded.map(({ key, type, version, commandId }) => ({
        key,
        type,
        version,
        commandId,
      })),
      events: stored.seeded.flatMap(({ events }) => decodeCanonicalNode(events) as unknown[]),
      schedules: [...birth.schedules]
        .sort((a, b) => a.ordinal - b.ordinal)
        .map(({ node }) => decodeCanonicalNode(node)),
      state: reconstructBirthState(birth, seedResources, decode),
      randomState: birthRandomState(birth),
      expectedSeedProjectionHash: birth.seedProjectionHash,
    },
    decode,
  );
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
  /** The town it is started from, whose owners enter with its keeper, and who else may. */
  readonly from?: { readonly townWorldId: string; readonly entry: WorldEntry };
  /** How its time runs, where the pack leaves that to the starter; absent, as the pack says. */
  readonly time?: WorldTime;
}

/** Who may enter a world: anyone who names it, those invited, or its keeper alone. */
export const WORLD_ENTRIES = ["anyone", "invited", "one"] as const;
export type WorldEntry = (typeof WORLD_ENTRIES)[number];

/** A person's way into a private world, at the place its state is kept. */
export interface EnteredWorld {
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
  /** What they may do there: play, or only watch. */
  readonly as: "play" | "watch";
  readonly entry: WorldEntry;
}

/** A private world as an owner of its town sees it whom nobody let in. */
export type OverseenWorld = Omit<EnteredWorld, "as"> & { readonly as: "oversee" };

/** Everything one birth stores. */
export interface WorldStart extends Omit<StartWorldRequest, "pack" | "time"> {
  /** Called once under the town lock, after admission has ruled out a repeated case. */
  readonly deal?: (cursor: string | null) => { next: string; start: WorldStart };
  readonly dealStreams?: BirthState["randomStreams"];
  readonly pack: PackBirth;
  /** The pack's clock policy, with the starter's choice of `time` where the pack leaves it to them. */
  readonly clock: GenesisClockPolicy;
  readonly requestHash: string;
  readonly birthKey: string;
  readonly installationId: string;
  readonly world: { readonly worldId: string; readonly timelineId: string };
  readonly partitions: readonly BirthPartition[];
  /** The world's own birth header; its other rows are the pack's shared ones. */
  readonly header: Pick<BirthState, "statePartitionId" | "scalars" | "seedProjectionHash">;
  readonly journal: JournalExecuteRequest;
  readonly opening?: ReturnType<typeof openingEvidence>;
  readonly live: readonly LiveHandoff[];
}

/** How a new world's time runs: on its own, as the town's does, or only with what its player does. */
export const WORLD_TIMES = ["own", "play"] as const;
export type WorldTime = (typeof WORLD_TIMES)[number];

export type WorldStartRefusal =
  | "WORLD_LIMIT_REACHED"
  | "WORLD_START_RULE_UNSET"
  | "TIME_NOT_OFFERED";

const START_REFUSALS: Readonly<Record<WorldStartRefusal, string>> = {
  WORLD_LIMIT_REACHED: "You already keep as many worlds as this town allows one person.",
  WORLD_START_RULE_UNSET:
    "This town's operator has not said how many worlds one person may keep, so none can start.",
  TIME_NOT_OFFERED: "Time doesn't run that way in worlds started here. Leave out time.",
};

/** This person can't start this world. The message is for them. */
export class WorldStartRefusedError extends Error {
  constructor(
    readonly code: WorldStartRefusal,
    readonly worlds: readonly string[] = [],
  ) {
    super(
      START_REFUSALS[code] +
        (worlds.length
          ? ` You keep ${worlds.join(", ")}. You can give up a world to make room.`
          : ""),
    );
    this.name = "WorldStartRefusedError";
  }
}

export interface WorldInvitationOptions {
  readonly singleUse?: boolean;
  readonly personId?: string;
  readonly starting?: boolean;
  readonly capacity?: number;
}
export type WorldInvitationResult =
  | { readonly validUntil: string }
  | "withdrawn"
  | "refused"
  | "one"
  | "world-full"
  | "world-over";

/** The operator's rule for the worlds people keep. Idle days left out are 14 for a guest, else 365. */
export interface WorldStartRule {
  readonly worldsPerPerson: number;
  readonly guestIdleDays?: number;
  readonly guestLimit?: number;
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
  /** What a town stores of its own birth, for `storedPackBirth`. */
  readTown(
    authorization: RuntimeAuthorizationContext,
    town: { readonly worldId: string; readonly timelineId: string },
  ): Promise<StoredPackBirth>;
  /**
   * Lets the caller into the world the words of an invitation are to, or the one they name when it is
   * open to anyone or they are in it already. Undefined: they may not enter. `oversee`: an owner of
   * the town whom nobody let in; they have an owner's views there and are not in it.
   */
  enter(
    authorization: RuntimeAuthorizationContext,
    way: { readonly invitation: string } | { readonly worldId: string },
  ): Promise<EnteredWorld | OverseenWorld | undefined>;
  /** The leader issues an invitation, or withdraws all of this kind with null. */
  invite(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    kind: EnteredWorld["as"],
    invitation: string | null,
    options?: WorldInvitationOptions,
  ): Promise<WorldInvitationResult>;
  /** A player read or acted. `waiting`: a game there now waits on a player, so it never expires. */
  markPlayed(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    waiting: boolean,
  ): Promise<boolean>;
}

/** The clock a world is born with. A time the pack doesn't offer is refused; unsaid is `own`. */
function clockBornWith(clock: GenesisClockPolicy, time: WorldTime | undefined): GenesisClockPolicy {
  const offered = clock.time ?? "own";
  if (offered === "either") return { ...clock, time: time ?? "own" };
  if (time !== undefined && time !== offered) throw new WorldStartRefusedError("TIME_NOT_OFFERED");
  return clock;
}

/**
 * Starts one person's own world at the pack's arrival state (genesis without an opening),
 * under IDs of its own that derive from the tenant and the case.
 */
export function startWorld(
  request: StartWorldRequest,
  store: Pick<KeptWorldStore, "start">,
): Promise<ProvisionedWorld> {
  const { time, ...asked } = request;
  const { authorization, caseId, keeper, pack } = asked;
  const { tenantId } = authorization;
  const clock = clockBornWith(pack.genesis.clock, time);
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
  const { state } = pack.genesis;
  const initial =
    pack.genesis.authoringDeclarations?.openingRun === undefined
      ? pack.genesis.randomState
      : birthRandomState(pack.shared.birth);
  const { scriptedCognition } = state;
  const seeded = {
    ...renamed,
    state: { ...renamed.state, ...(scriptedCognition === undefined ? {} : { scriptedCognition }) },
  };
  const build = (randomState: string): WorldStart => {
    const projection = seedProjectionHash({ ...seeded, randomState });
    const birth: GenesisBirth = {
      ...pack.genesis,
      ...seeded,
      randomState,
      clock,
      world: own.world,
      genesisCommandId: own.genesisCommandId,
      seedCommands: own.seedCommands,
      expectedSeedProjectionHash: projection,
    };
    const [partition, partitions] = firstOf(birth);
    const installationId = `installation:${caseId}`;
    return {
      ...asked,
      ...(pack.opening && { opening: openingEvidence(pack.opening, birth.world) }),
      clock,
      requestHash: sha256Hex(
        canonicalBytes({
          kind: "clockgrove.world-start-request",
          version: 1,
          tenantId,
          keeper,
          artifact: pack.genesis.artifact,
          ...(asked.from && { from: asked.from }),
          ...(clock.time !== undefined && { time: clock.time }),
        }),
      ),
      birthKey,
      installationId,
      world: { worldId: birth.world.worldId, timelineId: birth.world.timelineId },
      partitions,
      header: { ...own.header, seedProjectionHash: projection },
      journal: worldBornRequest(
        authorization,
        birth,
        partitions,
        caseId,
        partition,
        installationId,
      ),
      live: liveHandoffs(pack.places, birth, partitions),
    };
  };
  if (!asked.from || pack.fixedPrivateSeed) return store.start(build(initial));
  const privateStart = (randomState: string): WorldStart => ({
    ...build(randomState),
    dealStreams: randomStreamRows(randomState),
  });
  if (!pack.decks) return store.start(privateStart(privateStreams(initial)));
  return store.start({
    ...build(initial),
    deal(cursor) {
      const randomState = cursor ?? privateStreams(initial);
      let next = restoreNamedRandomState(randomState);
      // Reserve a whole sequence for every kind of chance, including later games.
      for (const stream of Object.keys(next)) next = jumpNamedRandomStream(next, stream);
      return { next: serializeNamedRandomState(next), start: privateStart(randomState) };
    },
  });
}

// Sample full generator states at the application boundary. An opening's past
// draws still count, but the public pack cannot predict what comes next.
function privateStreams(initial: string): string {
  const streams = Object.values(restoreNamedRandomState(initial));
  return serializeNamedRandomState(
    Object.fromEntries(
      streams.map((stream) => {
        const words = crypto.getRandomValues(new Int32Array(stream.state.length));
        return [stream.name, { ...stream, state: Array.from(words, BigInt) }];
      }),
    ),
  );
}
