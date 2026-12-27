import {
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  type JournalPostCommitNotifier,
  JournalRangeReader,
  NO_METRICS,
  type PlaceMessage,
  type RuntimeAuthorizationContext,
  type StoredEvent,
  verifyPartitionReplay,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { PlaceDeclaration } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlDispatchStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { previewSeedProjection, seedGenesis } from "@clockgrove/simulator";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { recordOpening } from "../../../packages/simulator/src/opening-run.js";
import { loadPack, WORLDS_ROOT } from "../../../packages/simulator/test/conformance/pack-source.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { deliverPlaceMessages, readPlaceMessages } from "../src/place-messages.js";
import { seedProvisioningBirth } from "../src/provisioning-birth.js";
import type { RuntimeScope } from "../src/types.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import {
  advanceCommand,
  commandRequest,
  type PackSource,
  type ProvisionedPartition,
  packArtifact,
  packWorld,
  type truthOf,
} from "./world-fixture.js";

type Doc = Record<string, unknown>;

const numbered = (kind: string) => (index: number) =>
  `places.${kind}-${String(index).padStart(3, "0")}`;
export const room = numbered("room");
export const traveller = numbered("traveller");
export const satchel = numbered("satchel");
export const coin = numbered("coin");
export const larder = numbered("larder");
export const basket = numbered("basket");
export const place = numbered("place");

/**
 * A world of `places` with one room each, and in each a traveller, a satchel and a coin.
 * `declared` false leaves the places out, so the same rooms run as one.
 */
export async function placesSource({
  places,
  declared = true,
  perceive = false,
  change = (own) => own,
  openingMs,
  visitors,
  ownership,
  escaped = false,
  stocked = false,
  quietTown,
}: {
  readonly places: number;
  readonly declared?: boolean;
  readonly perceive?: boolean;
  /** Declares other places than one to each room. */
  readonly change?: (places: readonly PlaceDeclaration[]) => readonly PlaceDeclaration[];
  /** How long the world runs before anyone arrives. */
  readonly openingMs?: bigint;
  /** What a visitor policy over the rooms says besides them; without it the pack has none. */
  readonly visitors?: object;
  /** Whose things are, as the behavior policy says it. */
  readonly ownership?: object;
  /** The pack spells the field that declares its places with an escape, which says the same. */
  readonly escaped?: boolean;
  /** Each room has a larder and a basket too, with food in them. */
  readonly stocked?: boolean;
  /** A town has only residents, with dry weather for measuring quiet days. */
  readonly quietTown?: boolean;
}): Promise<PackSource> {
  const { source } = await loadPack(`${WORLDS_ROOT}/fixture`);
  const { manifest, resources } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Doc;
  const kept = new Map<string, Uint8Array>();
  const write = async (id: string, path: string, value: object) => {
    const plain = encodeResource(value);
    const bytes =
      escaped && id === "places.behavior"
        ? new TextEncoder().encode(
            new TextDecoder().decode(plain).replace('"places":', '"\\u0070laces":'),
          )
        : plain;
    kept.set(path, bytes);
    return { id, path, version: 1, sha256: await sha256Hex(bytes) };
  };
  const indexes = Array.from({ length: places }, (_, index) => index);
  const hall = JSON.stringify(read("spaces/hall.json"), (_, value) =>
    typeof value === "bigint" ? `${value}n` : value,
  );
  const space = (id: string) =>
    JSON.parse(
      hall.replace(/"(?:beacon\.hall|frame-hall|hall)"/gu, JSON.stringify(id)),
      (_, value) =>
        typeof value === "string" && /^-?\d+n$/u.test(value) ? BigInt(value.slice(0, -1)) : value,
    );
  const containment = (state: object) => ({
    "clockgrove.containment": { type: "clockgrove.containment", version: 1, state },
  });
  const kinds = {
    "places.traveller-kind": {
      ...read("archetypes/keeper.json"),
      components: {
        ...(read("archetypes/keeper.json").components as object),
        ...containment({ kind: "object", capacity: 1 }),
      },
    },
    "places.thing-kind": {
      version: 1,
      traits: [],
      components: containment({ kind: "object", capacity: 1 }),
    },
    ...(stocked && {
      "places.larder-kind": {
        ...{ version: 1, traits: [] },
        components: {
          "clockgrove.resource": {
            ...{ type: "clockgrove.resource", version: 1 },
            state: { kind: "food", quantity: 3 },
          },
        },
      },
    }),
  };
  const actor = (id: string, index: number, kind: string) => ({
    id,
    archetype: { id: kind, version: 1 },
    capabilities: [],
    traits: [],
    overrides: [],
    ...(quietTown && { lifecycle: { bornAt: 0n, generation: 0, householdId: id, parentIds: [] } }),
    placement: { coordinates: [100n, 100n], space: { id: room(index), version: 1 } },
  });
  const behavior = read("policies/behavior.json") as { policy?: object };
  const interval = quietTown ? { decisionIntervalMs: 259_200_000n } : {};
  if (quietTown) {
    const { source: reference } = await loadPack(WORLDS_ROOT + "/fixture/reference");
    Object.assign(manifest, { randomStreams: reference.manifest.randomStreams });
    const path = "policies/behavior.json";
    const { policy } = decodeResource(reference.resources[path]!, path) as {
      policy: { lifecycle: { kinds: { reproduction: object }[] } };
    };
    const kind = policy.lifecycle.kinds[0]!;
    const lifecycle = {
      ...policy.lifecycle,
      kinds: [
        {
          ...kind,
          archetypes: ["places.traveller-kind@1"],
          successorRule: null,
          reproduction: { ...kind.reproduction, maxPopulation: 12_800 },
        },
      ],
    };
    const { environment } = behavior.policy as { environment: object };
    const weatherSegments = [
      { durationMs: 86_400_000n, rainIntensity: 0, temperatureBand: "mild" },
    ];
    behavior.policy = {
      ...behavior.policy,
      ...interval,
      lifecycle,
      environment: { ...environment, weatherSegments },
    };
  }
  const policies: [string, object][] = [
    ["clock", { ...read("policies/clock.json"), ...interval }],
    ["crisis-referral", read("policies/crisis-referral.json")],
    ["ai-disclosure", read("policies/ai-disclosure.json")],
    [
      "behavior",
      {
        ...behavior,
        policy: {
          ...behavior.policy,
          // What passes from the one to the other in a room, which a gift may do too.
          ...(stocked && {
            processes: indexes.map((index) => ({
              id: `places.supper-${index}`,
              principalId: "principal-places",
              ...{ firstAtMs: 86_400_000n, periodMs: 86_400_000n },
              command: {
                type: "resource.transfer",
                payload: {
                  ...{ schemaVersion: 1, kind: "food", quantity: 1 },
                  ...{ fromObjectId: larder(index), toObjectId: basket(index) },
                },
              },
            })),
          }),
          ...(ownership && { ownership }),
          ...(declared && {
            places: change(
              indexes.map((index) => ({ placeId: place(index), spaces: [room(index)] })),
            ),
          }),
        },
      },
    ],
  ];
  if (perceive)
    policies.push([
      "perception",
      {
        type: "clockgrove.perception-policy",
        schemaVersion: 1,
        actors: indexes.map(traveller),
        modality: "sight",
        modalities: {},
        policy: {
          version: 3,
          modalities: [{ modality: "sight", range: 20000 }],
          ...{ viewers: [], subscribers: [], attention: [], occlusions: [], access: [] },
        },
      },
    ]);
  if (visitors)
    policies.push([
      "visitors",
      {
        type: "clockgrove.visitor-policy",
        schemaVersion: 1,
        entrySpaceId: room(0),
        spaces: indexes.map((index) => ({
          ...{ id: room(index), name: `Room ${index}`, description: "A bare room.", exits: [] },
        })),
        entities: [],
        ...visitors,
      },
    ]);
  const all = <T>(items: readonly T[], one: (item: T) => Promise<unknown>) =>
    Promise.all(items.map(one));
  Object.assign(manifest, {
    id: "clockgrove.places-world",
    version: "1.0.0",
    ...(openingMs !== undefined && { openingRun: { durationMs: openingMs } }),
    spaces: await all(indexes, (index) =>
      write(room(index), `spaces/${room(index)}.json`, space(room(index))),
    ),
    archetypes: await all(Object.entries(kinds), ([id, kind]) =>
      write(id, `archetypes/${id}.json`, { ...kind, id }),
    ),
    actors: quietTown
      ? await all(indexes, (i) =>
          write(
            traveller(i),
            "actors/" + traveller(i) + ".json",
            actor(traveller(i), i, "places.traveller-kind"),
          ),
        )
      : (
          await all(indexes, (index) =>
            Promise.all([
              write(
                traveller(index),
                `actors/${traveller(index)}.json`,
                actor(traveller(index), index, "places.traveller-kind"),
              ),
              write(
                satchel(index),
                `actors/${satchel(index)}.json`,
                actor(satchel(index), index, "places.thing-kind"),
              ),
              write(
                coin(index),
                `actors/${coin(index)}.json`,
                actor(coin(index), index, "places.thing-kind"),
              ),
              ...(stocked
                ? [larder(index), basket(index)].map((id) =>
                    write(id, `actors/${id}.json`, actor(id, index, "places.larder-kind")),
                  )
                : []),
            ]),
          )
        ).flat(),
    policies: await all(policies, ([id, policy]) =>
      write(`places.${id}`, `policies/${id}.json`, policy),
    ),
    traits: [await write("beacon.needs", "traits/needs.json", read("traits/needs.json"))],
    components: [
      ...["clockgrove.conversation-mode", "clockgrove.needs", "clockgrove.containment"],
      ...(stocked ? ["clockgrove.resource"] : []),
    ].map((type) => ({ type, version: 1 })),
    rules: [],
    cognitiveSeeds: [],
    capabilities: [],
  });
  return { ...source, resources: Object.fromEntries(kept) } as never;
}

/** The pack as a world, its seed hash worked out from what it seeds. */
export async function placesWorld(options: Parameters<typeof placesSource>[0]) {
  const source = await placesSource(options);
  const manifest = source.manifest as { expectedSeedProjectionHash: string };
  const world = await packWorld(source).catch((error: Error) => {
    const actual = /, actual ([0-9a-f]{64})/u.exec(error.message)?.[1];
    if (actual === undefined) throw error;
    manifest.expectedSeedProjectionHash = actual;
    return packWorld(source);
  });
  if (world.behavior === null) throw new Error("the pack has a behavior policy");
  return { ...world, behavior: world.behavior };
}

/** The pack as a world with its opening recorded, as a build of it records one. */
export async function withOpening(source: PackSource) {
  const ports = { sha256: sha256Hex };
  const manifest = source.manifest as { expectedSeedProjectionHash: string };
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(preview.error.message);
  manifest.expectedSeedProjectionHash = preview.value.actual;
  const { artifact } = await packArtifact(source);
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(seeded.error.message);
  const opening = await recordOpening(source, seeded.value, ports);
  if (!opening.ok) throw new Error(`${opening.error.code}: ${opening.error.message}`);
  const opened = { ...source, openingBytes: opening.value };
  const born = await seedProvisioningBirth(artifact, opened);
  if (!born.ok) throw new Error(born.refusal.message);
  return { source: opened, artifact, birth: born.birth };
}

/** The places of a provisioned world, each run by an owner of its own over one connection. */
export function placeOwners(
  client: PostgreSqlClient,
  provisioned: ProvisionedPartition,
  sql: ReturnType<typeof truthOf>,
  notify: JournalPostCommitNotifier["notify"] = async () => {},
) {
  const { target } = provisioned.partition;
  const owner = new PostgreSqlCommandOwner(client, NO_METRICS, { notify });
  const scopeOf = (spaceId: string): RuntimeScope => ({
    ...target,
    spaceId: decodeOpaqueId(spaceId, "SpaceId"),
  });
  const partitionOf = (index: number) =>
    `${provisioned.world.birth.world.partitionId}:${room(index)}`;
  /** The place `index` as a request names it: its own partition and stream. */
  const at = (index: number): ProvisionedPartition => ({
    ...provisioned,
    partition: {
      ...provisioned.partition,
      route: {
        partitionId: decodeOpaqueId(partitionOf(index), "PartitionId"),
        spaceId: decodeOpaqueId(room(index), "SpaceId"),
        streamId: decodeOpaqueId(`${partitionOf(index)}:stream`, "StreamId"),
      },
    },
  });
  const revisionOf = async (index: number) =>
    BigInt(
      await sql(`SELECT revision FROM clockgrove.partition_states
        WHERE partition_id = '${partitionOf(index)}'`),
    );
  const act = async (
    index: number,
    key: string,
    type: string,
    fields: object,
    /** Who does it, when that is a character; else the operator. */
    actor?: string,
    /** The place's revision the act was made against; else the one it is at. A clock control has none. */
    revision?: bigint | null,
  ): Promise<WorldCommandResult> => {
    const place = at(index);
    const expected = revision === undefined ? await revisionOf(index) : revision;
    const command = advanceCommand(provisioned.world, key, 0n, expected);
    return executeWorldCommand(
      {
        ...commandRequest(place, {
          ...command,
          type,
          payload: { schemaVersion: 1, ...fields },
          attribution: { ...command.attribution, ...(actor && { effectiveActorId: actor }) },
        }),
        ...(revision === null && { trustedWallTime: () => BigInt(Date.now()) }),
      },
      {
        journal: new PostgreSqlWorldCommandJournal(client, { notify }),
        ...owner.behaviorPorts(provisioned.authorization, scopeOf(room(index))),
      },
    );
  };
  /** A clock control given to the owner of one place. */
  const clock = (index: number, key: string, { type }: { readonly type: string }) =>
    act(index, key, type, {}, undefined, null);
  const answer = (scope: RuntimeScope, message: PlaceMessage) =>
    owner.answerPlace(scope, message, () => BigInt(Date.now()));
  const messages = async (commandId: string) =>
    (await readPlaceMessages(client, target.tenantId, `${commandId}:dispatch:world-reactions`))
      .messages;
  /** Takes every message not yet taken, as the queue's consumer does, until none is left. */
  const deliver = async (): Promise<void> => {
    for (;;) {
      const waiting = JSON.parse(
        await sql(`SELECT coalesce(json_agg(json_build_object('schemaVersion', 2,
            'channel', dispatch.channel, 'messageId', dispatch.dispatch_id,
            'tenantId', dispatch.tenant_id, 'worldId', dispatch.world_id,
            'timelineId', dispatch.timeline_id, 'sourceEventId', dispatch.event_id,
            'correlationId', event.correlation_id, 'payload', dispatch.payload)
            ORDER BY dispatch.created_at, dispatch.dispatch_id), '[]')
          FROM clockgrove.event_dispatches AS dispatch
          JOIN clockgrove.events AS event USING (tenant_id, event_id)
          WHERE dispatch.channel = 'world-reactions' AND dispatch.consumed_at IS NULL`),
      ) as { messageId: string }[];
      if (waiting.length === 0) return;
      for (const message of waiting) {
        const undoLine = await deliverPlaceMessages(
          (after) => readPlaceMessages(client, target.tenantId, message.messageId, after),
          answer,
        );
        const disposition = await new PostgreSqlDispatchStore(client).consumeWorldReaction(
          message as never,
          async () => {},
          undoLine,
        );
        if (disposition === "invalid") throw new Error(`refused ${message.messageId}`);
      }
    }
  };
  const reader = (as: RuntimeAuthorizationContext = provisioned.authorization) =>
    new JournalRangeReader(new PostgreSqlJournalRangeSource(client, as), JOURNAL_EVENT_REGISTRY);
  /** Each place's whole record, as the journal's reader verifies it. */
  const records = async (): Promise<StoredEvent[][]> => {
    const heads: Record<string, number> = JSON.parse(
      await sql(`SELECT json_object_agg(partition_id, covered_head_sequence ORDER BY partition_id)
        FROM clockgrove.partition_states`),
    );
    const read: StoredEvent[][] = [];
    for (const [partition, head] of Object.entries(heads)) {
      const partitionId = decodeOpaqueId(partition, "PartitionId");
      const { tenantId, timelineId } = target;
      const range = { from: 1n, to: BigInt(head) };
      read.push(await reader().readPartition({ tenantId, timelineId, partitionId }, range));
    }
    return read;
  };
  /** Replays each place from its own birth: how it differs from what is kept, and events applied. */
  const replay = async (read: readonly StoredEvent[][]) => {
    const replayed: [readonly string[], number][] = [];
    for (const record of read) {
      const { mismatches, full } = await verifyPartitionReplay(
        provisioned.authorization,
        { ...target, partitionId: record[0]!.partitionId },
        "exact",
        {
          snapshots: new PostgreSqlSnapshotStore(client),
          artifacts: new PostgreSqlArtifactStore(client),
          events: reader(),
          birth: new PostgreSqlWorldProvisioningStore(client),
          decodeResource,
        },
      );
      replayed.push([mismatches, full.eventsApplied]);
    }
    return replayed;
  };
  return {
    act,
    answer,
    at,
    clock,
    deliver,
    messages,
    owner,
    partitionOf,
    reader,
    records,
    replay,
    revisionOf,
    scopeOf,
  };
}
