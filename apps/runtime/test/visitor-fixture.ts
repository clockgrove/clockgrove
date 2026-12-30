import {
  allowDecision,
  executeWorldCommand,
  type WorldCommandPorts,
} from "@clockgrove/application";
import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlDispatchStore,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { createSimulatorPackPorts, previewSeedProjection } from "@clockgrove/simulator";
import {
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations } from "../../../scripts/database/lib.mjs";
import { recordCommittedPerceptions } from "../src/perceptions.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { roundsGame } from "./rounds-game.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

/** How the consumer settles each reaction the world has sent, in the order they were sent. */
export async function settledReactions(
  sql: ReturnType<typeof truthOf>,
  client: PostgreSqlClient,
): Promise<readonly string[]> {
  const envelopes = JSON.parse(
    await sql(`SELECT json_agg(json_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,
 'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,
 'correlationId',e.correlation_id,'payload',d.payload) ORDER BY e.partition_sequence)
 FROM clockgrove.event_dispatches d JOIN clockgrove.events e USING (tenant_id,event_id)`),
  );
  const store = new PostgreSqlDispatchStore(client);
  const settled: string[] = [];
  for (const envelope of envelopes)
    settled.push(
      `${envelope.messageId.split(":")[0]} ${await store.consumeWorldReaction(envelope, async () => {})}`,
    );
  return settled;
}

type VisitorVariant =
  | "standing"
  | "sight"
  | "sound"
  | "sensory-targets"
  | "dark"
  | "carried-hum"
  | "dark-carrying"
  | "dark-notebook"
  | "media"
  | "pebble-day"
  | "pebble-dark"
  | "bringing"
  | "planted"
  | "falling-light"
  | "two-players"
  | "clash"
  | "amounts"
  | "places"
  | "places-games"
  | "places-rounds"
  | "dark-bearing"
  | "bearing";

/** The dark variant's carrying world: a hammer too heavy to lift, an axe too big for the chest and the way north. */
const CARRYING_FACTS = [
  { subject: "beacon.hammer", fact: "mass", value: 60_000 },
  { subject: "beacon.axe-01", fact: "size", value: "armful" },
  { subject: "beacon.chest", fact: "size", value: "hand" },
];

/** What the `bearing` world says of its chest, which may leave its room but not with the `indoors` role, nor be lifted with `handsOff`. */
const BEARING_FACTS = [{ subject: "beacon.chest", fact: "people", value: 2 }];

/** What the `planted` world calls its hammer, and its desk, which only touch finds. */
export const PLANTED = { held: "Relic 4f2a", found: "Niche 9c1d" };

/** Puts a resource in the pack, and its hash in the manifest. */
export async function putResource(
  { manifest, resources }: FixtureSource,
  list: "archetypes" | "policies",
  path: string,
  value: object,
) {
  const bytes = encodeResource(value);
  resources[path] = bytes;
  manifest[list].find((entry: { path: string }) => entry.path === path).sha256 =
    await sha256Hex(bytes);
}

/** Makes things of the lighthouse amounts, each a stack of units of a kind of its own. */
export async function comeInAmounts(
  source: FixtureSource,
  stacks: Readonly<
    Record<
      string,
      readonly [
        kind: string,
        quantity: number,
        option?: number | { lowAt: number; low: string; out: string },
      ]
    >
  >,
  recipes?: readonly object[],
  clashes?: readonly object[],
) {
  const edit = (list: "archetypes" | "policies", path: string, change: object) =>
    putResource(source, list, path, {
      ...(decodeResource(source.resources[path]!, path) as object),
      ...change,
    });
  const type = "clockgrove.resource";
  for (const [name, [kind, quantity, option]] of Object.entries(stacks)) {
    const path = `archetypes/${name}.json`;
    const { components } = decodeResource(source.resources[path]!, path) as { components: object };
    const resource = {
      type,
      version: 1,
      state: {
        kind,
        quantity,
        ...(typeof option === "number" && { capacity: option }),
        ...(typeof option === "object" && { lightNotices: option }),
      },
    };
    await edit("archetypes", path, { components: { ...components, [type]: resource } });
  }
  const path = "policies/behavior.json";
  const { policy } = decodeResource(source.resources[path]!, path) as { policy: object };
  const kinds = Object.entries(stacks)
    .filter(([, [kind]]) => kind !== "food" && kind !== "water")
    .map(([archetype, [kind]]) => ({
      kind,
      one: kind,
      many: `${kind}s`,
      mass: 10,
      splits: true,
      archetypeId: `beacon.${archetype}-kind@1`,
    }));
  if (!kinds.length) return;
  await edit("policies", path, {
    policy: {
      ...policy,
      trading: { schemaVersion: 1 },
      amounts: {
        schemaVersion: 1,
        kinds,
        ...(clashes && { clashes }),
        ...(recipes && { recipes }),
      },
    },
  });
}

/** Share the installed policy between direct journal and native Worker journeys. */
export async function visitorSource(asked?: VisitorVariant, soundCount = 1) {
  const carrying = asked === "dark-carrying";
  const noted = asked === "dark-notebook";
  const variant = carrying || noted ? "dark" : asked;
  const source = await buildVisitorWorldSource(
    variant === "sight" ||
      variant === "sound" ||
      variant === "planted" ||
      variant === "falling-light",
  );
  const pebble = variant === "pebble-day" || variant === "pebble-dark";
  const dark = variant === "dark" || variant === "media";
  if (variant === "planted") {
    // Names found nowhere else, so an answer that holds one says what its reader may not know.
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...visitors,
      entities: visitors.entities.map((item) => {
        if (item.id === "beacon.hammer") return { ...item, name: PLANTED.held };
        return item.id === "beacon.desk"
          ? { ...item, name: PLANTED.found, discoverBy: "touch" }
          : item;
      }),
      // A game that starts with the world takes in whoever arrives.
      games: [
        {
          id: "vigil",
          name: "Vigil",
          about: "Keep the light.",
          players: { min: 1, max: 4 },
          start: { on: "world" },
          endings: [
            {
              id: "dawn",
              name: "Dawn",
              how: "Time passes.",
              says: "It is dawn.",
              when: { is: "elapsed", ms: 1_000_000_000 },
              result: "win",
            },
          ],
        },
      ],
    });
  } else if (variant === "clash") {
    const left = {
      objectId: "beacon.axe-01",
      orders: [
        { id: "hold", force: 5, protection: 2, ground: 0, cover: 0, tiredness: 0, supplies: 0 },
      ],
    };
    const right = {
      objectId: "beacon.hammer",
      orders: [
        { id: "charge", force: 6, protection: 0, ground: 0, cover: 0, tiredness: 0, supplies: 0 },
      ],
    };
    const pair = { spaceId: "beacon.hall", left, right };
    await comeInAmounts(
      source,
      { "axe-01": ["guard", 20], hammer: ["rider", 14], chair: ["guest", 4] },
      undefined,
      [
        { ...pair, id: "crossing", chance: "even" },
        { ...pair, id: "plain" },
        { ...pair, id: "protected", right: { ...right, objectId: "beacon.chair" } },
      ],
    );
    source.manifest.expectedSeedProjectionHash =
      "82fc026a0d5688e404ef3a370e3b92ff1960a01ed08a62d0f72f1d2e9b56075f";
    source.manifest.randomStreams.push({
      ...source.manifest.randomStreams[0],
      name: "clash",
      state: [-1, 5, -6, 7],
      draws: 0,
    });
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...visitors,
      entities: visitors.entities.map((item) =>
        [left.objectId, right.objectId].includes(item.id)
          ? { ...item, targetUses: ["strike"], visitorUses: ["strike"] }
          : item,
      ),
    });
  } else if (variant === "amounts") {
    await comeInAmounts(source, { "axe-01": ["log", 20], hammer: ["coin", 12] });
    source.manifest.expectedSeedProjectionHash =
      "fc7b2bb7c4dfe00792be39bb7b1e21ee478078edf229c688ce22452b318ae9c7";
  } else if (variant?.startsWith("places")) {
    // The tower is a place of its own; the hall and the gallery are one.
    const path = "policies/behavior.json";
    const read = decodeResource(source.resources[path]!, path) as { policy: object };
    const spaces: string[] = source.manifest.spaces.map(({ id }: { id: string }) => id).sort();
    const above = spaces.filter((id) => !["beacon.gallery", "beacon.hall"].includes(id));
    const places = [
      { placeId: "beacon.below", spaces: spaces.filter((id) => !above.includes(id)) },
      { placeId: "beacon.above", spaces: above },
    ];
    const says = (id: string) => ({ id, says: id, heard: [id] });
    const facts = [{ id: "lit", claims: [{ ...says("lit"), true: true }, says("dark")] }];
    const stances = {
      schemaVersion: 1,
      subjects: [{ id: "lamp", undo: "kept", asked: ["the lamp"], facts }],
      characters: [{ actorId: "beacon.pilot", believes: ["lit"], subjects: [] }],
    };
    const policy = { ...read.policy, places, stances };
    await putResource(source, "policies", path, { ...read, policy });
    if (variant !== "places") {
      const upstairs = { is: "player-in", space: "beacon.gallery" };
      const game = { about: "Come in.", players: { min: 1, max: 2 } };
      const ending = { id: "over", name: "Over", how: "Wait.", says: "It is over.", result: "win" };
      const visitorsPath = "policies/visitors.json";
      await putResource(source, "policies", visitorsPath, {
        ...parseVisitorPolicy(decodeResource(source.resources[visitorsPath]!, visitorsPath)),
        games:
          variant === "places-rounds"
            ? [{ ...roundsGame("beacon.hammer"), players: { min: 2, max: 2 } }]
            : [
                {
                  ...game,
                  id: "visit",
                  name: "Visit",
                  start: { on: "event", type: "VisitorTransition" },
                  score: {
                    name: "Hints",
                    points: [{ id: "looked", worth: 1, when: upstairs, undo: "kept" }],
                  },
                  endings: [{ ...ending, when: { is: "elapsed", ms: 1_000_000_000 } }],
                },
                {
                  ...game,
                  id: "world",
                  name: "World",
                  start: { on: "world" },
                  endings: [{ ...ending, when: upstairs, world: "stops" }],
                },
              ],
      });
    }
  } else if (variant === "two-players" || variant === "falling-light") {
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...visitors,
      maximumPlayers: 2,
      ...(variant === "falling-light" && {
        spaces: visitors.spaces.map((s) => (s.id === "beacon.gallery" ? { ...s, dark: true } : s)),
        entities: visitors.entities.map((e) =>
          e.id === "beacon.hammer" ? { ...e, light: { flame: true, heat: true } } : e,
        ),
        structure: [
          { id: "beacon.chair", part: "post", bears: 30000 },
          { id: "beacon.hammer", part: "panel", restsOn: ["beacon.chair"], bears: 0 },
        ],
      }),
    });
  } else if (variant === "bearing" || variant === "dark-bearing") {
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    const mobility = visitors.mobility!;
    await putResource(source, "policies", path, {
      ...visitors,
      ...(variant === "dark-bearing" && {
        spaces: visitors.spaces.map((room) =>
          room.id === "beacon.tower" ? { ...room, dark: true } : room,
        ),
        entities: visitors.entities.map((item) =>
          item.id === "beacon.hammer" ? { ...item, light: { flame: true, heat: true } } : item,
        ),
      }),
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
      mobility: {
        ...mobility,
        archetypes: mobility.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
        bindings: [
          ...mobility.bindings,
          {
            ...{ policyId: "indoors", policyVersion: "1", scopeType: "role", scopeId: "indoors" },
            rules: { crossSpace: "deny" },
          },
          {
            ...{ policyId: "handsOff", policyVersion: "1", scopeType: "role", scopeId: "handsOff" },
            rules: { pickup: "deny" },
          },
        ],
      },
    });
  } else if (variant === "bringing") {
    // Members may bring a photo that becomes a print and a recording that becomes a cassette.
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...visitors,
      // A photo here needs no light: it can be seen in the dark gallery.
      spaces: visitors.spaces.map((space) =>
        space.id === "beacon.gallery" ? { ...space, dark: true } : space,
      ),
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
        recording: { becomes: "a cassette", needsPlayer: false, perVisitor: 3, worldTotal: 9 },
      },
    });
  } else if (variant === "sensory-targets" || variant === "carried-hum" || dark || pebble) {
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...visitors,
      ...(carrying && { carrying }),
      ...(noted && { notebook: true }),
      ...((dark || variant === "pebble-dark") && {
        spaces: visitors.spaces.map((space) =>
          space.id === "beacon.hall"
            ? {
                ...space,
                dark: true,
                lights: ["beacon.gallery"],
                // The axe is too wide for this way.
                ...(carrying && {
                  exits: space.exits.map((exit) =>
                    exit.name === "north" ? { ...exit, way: { width: "tight" } } : exit,
                  ),
                }),
              }
            : space,
        ),
      }),
      ...(variant === "dark" && {
        standingSounds: Array.from({ length: soundCount }, (_, index) => ({
          id: index ? `hum-${index}` : "hum",
          spaceId: "beacon.tower",
          radius: 2,
          silentWhenBurningIn: ["beacon.hall", "beacon.gallery"],
          description: "A low hum.",
          stopped: index ? `Tone ${index} stops.` : "The hum stops.",
          returned: index ? `Tone ${index} returns.` : "The hum returns.",
        })),
      }),
      ...(variant === "carried-hum" && {
        standingSounds: [
          {
            id: "hum",
            entityId: "beacon.axe-01",
            radius: 2,
            silentWhenBurningIn: ["beacon.hall"],
            description: "A low hum.",
            stopped: "The hum stops.",
            returned: "The hum returns.",
          },
        ],
      }),
      ...(pebble && {
        standingSounds: [
          {
            id: "hum",
            entityId: "beacon.axe-01",
            radius: 0,
            silentWhenLit: true,
            description: "A low hum.",
            stopped: "The hum stops.",
            returned: "The hum returns.",
          },
        ],
        stateConditions: [
          {
            entityId: "beacon.axe-01",
            state: "found",
            actions: ["touch", "referee"],
            dark: true,
            soundId: "hum",
            reason: "The pebble must hum in the dark.",
          },
        ],
      }),
      entities: visitors.entities.map((item) => {
        if (pebble) {
          return item.id === "beacon.axe-01"
            ? {
                ...item,
                name: "Humming pebble",
                description: "A smooth, vibrating stone.",
                discoverBy: "touch",
              }
            : item;
        }
        if (variant === "carried-hum")
          return item.id === "beacon.hammer"
            ? { ...item, light: { flame: true, heat: true } }
            : item;
        if (dark && item.id === "beacon.hammer")
          return { ...item, light: { flame: true, heat: true } };
        // The asset is deliberately absent from the manifest: the engine never reads the file.
        if (variant === "media" && item.id === "beacon.chest") {
          return {
            ...item,
            media: {
              kind: "recording",
              transcript: "Day nine. The river took the lower passage.",
              assetId: "beacon.tape-01",
              needsLight: true,
            },
          };
        }
        if (variant === "dark") {
          if (item.id === "beacon.axe-01") return { ...item, discoverBy: "listen" };
          if (item.id === "beacon.chair") return { ...item, group: "glasses" };
        }
        if (item.id === "beacon.glass") return { ...item, group: "glasses" };
        if (item.id === "beacon.desk")
          return {
            ...item,
            discoverBy: "touch",
            ...(variant === "media" && {
              media: { kind: "recording", transcript: "Carved into the drawer: north is safe." },
            }),
          };
        return item;
      }),
    });
  } else if (variant === "standing") {
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...visitors,
      rousing: [
        { event: "needs.changed", when: { objectId: "beacon.master" }, text: "The hour strikes." },
      ],
    });
  } else if (variant) {
    const path = "policies/perception.json";
    const perception = decodeResource(source.resources[path]!, path) as {
      modality: string;
      policy: { modalities: { modality: string }[] };
    };
    perception.modality = variant;
    perception.policy.modalities = perception.policy.modalities.filter(
      (m) => m.modality === variant,
    );
    await putResource(source, "policies", path, perception);
  }
  // A light that water can put out starts among the world's materials.
  if (dark || ["carried-hum", "falling-light", "dark-bearing"].includes(variant ?? "")) {
    const seed = await previewSeedProjection(source, { sha256: sha256Hex });
    if (!seed.ok) throw new Error(seed.error.message);
    source.manifest.expectedSeedProjectionHash = seed.value.actual;
  }
  return source;
}

export async function visitorFixture(
  fixture: DatabaseFixture,
  variant?: VisitorVariant,
  referee?: WorldCommandPorts["referee"],
  /** Whether residents perceive what visitors do, by the perception policy of the installed pack. */
  perceives = false,
  configure?: (source: FixtureSource) => Promise<void>,
  characterModel?: WorldCommandPorts["characterModel"],
  wallTime?: WorldCommandPorts["wallTime"],
) {
  await applyMigrations(fixture.tools, fixture.environment);
  const source = await visitorSource(variant);
  await configure?.(source);
  const packed = await packWorld(source);
  if (!packed.behavior) throw new Error("missing fixture behavior");
  const world = { ...packed, behavior: packed.behavior };
  const provisioned = await provisionTestWorld(fixture, world, "reader");
  const {
    partition: { target, route },
  } = provisioned;
  const sql = truthOf(fixture);
  const policy = parseVisitorPolicy(
    decodeResource(source.resources["policies/visitors.json"]!, "visitors.json"),
  );
  const authorization = {
    ...provisioned.authorization,
    callerKind: "person" as const,
    authentication: {
      method: "issuer-token" as const,
      issuer: "fixture",
      authenticatedAt: 0,
      expiresAt: 1000,
    },
  };
  const identity = {
    principalId: authorization.principalId,
    worldMembershipId: decodeOpaqueId("reader-member", "WorldMembershipId"),
    personaId: decodeOpaqueId("reader-persona", "WorldPersonaId"),
  };
  await sql(`INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    VALUES ('${target.tenantId}','${target.worldId}','${target.timelineId}','${route.spaceId}','reader','reader-member','reader-persona',ARRAY['member'],ARRAY['runtime:world-command','runtime:world-observe'],'${JSON.stringify(authorization.privacyCeiling)}',now())`);
  const validated = await validateWorldPack(
    source,
    createSimulatorPackPorts({ sha256: sha256Hex }),
  );
  if (!validated.ok) throw new Error("invalid fixture");
  const visitors = {
    policy,
    spaceDefinitions: validated.value.spaces,
    contentHash: world.behavior.contentHash,
    ...(variant === "dark-carrying" && { facts: CARRYING_FACTS }),
    ...((variant === "bearing" || variant === "dark-bearing") && { facts: BEARING_FACTS }),
  };
  const submit = (
    key: string,
    input?: string | object,
    expected: bigint | null = null,
    actor = identity,
    ordinary?: string,
    timelineId = target.timelineId,
    journal?: WorldCommandPorts["journal"],
    visitorSpaceId?: SpaceId,
  ) => {
    const exit = typeof input === "string" ? input : undefined;
    const base = advanceCommand(world, key, 0n, expected);
    const attribution = {
      ...base.attribution,
      ...actor,
      effectiveActorId: actor.personaId,
    };
    const command = {
      ...base,
      target: { ...base.target, timelineId },
      attribution,
      type:
        ordinary ??
        (typeof input === "object"
          ? "visitor.mobility"
          : exit === undefined
            ? "visitor.join"
            : "visitor.move"),
      payload: ordinary
        ? { schemaVersion: 1, ...(input as object) }
        : typeof input === "object"
          ? { schemaVersion: 1, action: input }
          : { schemaVersion: 1, ...(exit === undefined ? {} : { exit }) },
    };
    return withClient(fixture.environment, (client) =>
      executeWorldCommand(
        {
          ...commandRequest(provisioned, command),
          ...(visitorSpaceId && { visitorSpaceId }),
          authorization: { ...authorization, principalId: actor.principalId },
          authorityDecision: allowDecision({
            ...target,
            timelineId,
            commandId: command.commandId,
            attribution,
            inputs: {
              ...actor,
              callerKind: authorization.callerKind,
              authentication: authorization.authentication,
              privacyCeiling: authorization.privacyCeiling,
              roles: [decodeOpaqueId("member", "RoleId")],
              grants: ["runtime:world-command", "runtime:world-observe"].map((grant) =>
                decodeOpaqueId(grant, "GrantRef"),
              ),
            },
          }),
        },
        {
          journal:
            journal ??
            new PostgreSqlWorldCommandJournal(
              client,
              configure && perceives
                ? {
                    async notify(result) {
                      await recordCommittedPerceptions(
                        client,
                        new PostgreSqlArtifactStore(client),
                        result,
                      );
                    },
                  }
                : undefined,
            ),
          behavior: provisioned.behavior,
          ...(variant === "sensory-targets" && {
            referee: {
              alias: "referee",
              dispatch() {
                throw new Error("A grouped target must be refused before referee dispatch.");
              },
            },
          }),
          ...(referee && { referee }),
          ...(variant === "places-games" && { mayStop: async () => true }),
          ...(perceives && {
            perception: new PostgreSqlCommandOwner(client).behaviorPorts(
              provisioned.authorization,
              { ...target, spaceId: route.spaceId },
            ).perception,
          }),
          ...(characterModel && { characterModel }),
          ...(wallTime && { wallTime }),
          visitors,
        },
      ),
    );
  };
  return { sql, submit, authorization, target, route, identity, provisioned, policy, visitors };
}
