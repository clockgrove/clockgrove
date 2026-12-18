import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { allowDecision, executeWorldCommand } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { createSimulatorPackPorts, previewSeedProjection } from "@clockgrove/simulator";
import {
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

export async function visitorFixture(
  fixture: DatabaseFixture,
  variant?: "sight" | "sound" | "sensory-targets",
) {
  await applyMigrations(fixture.tools, fixture.environment);
  const source = await buildVisitorWorldSource(variant === "sight" || variant === "sound");
  if (variant === "sensory-targets") {
    const path = "policies/visitors.json";
    const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    const bytes = encodeResource({
      ...visitors,
      entities: visitors.entities.map((item) => {
        if (item.id === "beacon.glass") return { ...item, group: "glasses" };
        if (item.id === "beacon.desk") return { ...item, discoverBy: "touch" };
        return item;
      }),
    });
    source.resources[path] = bytes;
    source.manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
      await sha256Hex(bytes);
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
    const bytes = encodeResource(perception);
    source.resources[path] = bytes;
    source.manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
      await sha256Hex(bytes);
  }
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
    VALUES ('${target.tenantId}','${target.worldId}','${target.timelineId}','${route.spaceId}','reader','reader-member','reader-persona',ARRAY['member'],ARRAY['runtime:world-command'],'${JSON.stringify(authorization.privacyCeiling)}',now())`);
  const validated = await validateWorldPack(
    source,
    createSimulatorPackPorts({ sha256: sha256Hex }),
  );
  if (!validated.ok) throw new Error("invalid fixture");
  const submit = (
    key: string,
    input?: string | object,
    expected: bigint | null = null,
    actor = identity,
    ordinary?: string,
    timelineId = target.timelineId,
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
              grants: [decodeOpaqueId("runtime:world-command", "GrantRef")],
            },
          }),
        },
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
          visitors: {
            policy,
            spaceDefinitions: validated.value.spaces,
            contentHash: world.behavior.contentHash,
          },
        },
      ),
    );
  };
  return { sql, submit, authorization, target, route, identity, provisioned, policy };
}

/** Write a private variant of the lighthouse so the native owner installs these policies at birth. */
export async function writeDarkVisitorWorld(directory: string) {
  const source = await buildVisitorWorldSource();
  // The hidden chair doubles as a secret passage from the hall to the gallery.
  const chairPath = "actors/chair.json";
  const chair = decodeResource(source.resources[chairPath]!, chairPath) as { overrides: object[] };
  const portal = { type: "clockgrove.portal", version: 1 };
  source.manifest.components.push(portal);
  chair.overrides.push({
    ...portal,
    state: {
      status: "closed",
      endpoints: [
        { kind: "region", regionId: "hall" },
        { kind: "region", regionId: "beacon.gallery" },
      ],
    },
  });
  source.resources[chairPath] = encodeResource(chair);
  source.manifest.actors.find((entry: { path: string }) => entry.path === chairPath).sha256 =
    await sha256Hex(source.resources[chairPath]);
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const bytes = encodeResource({
    ...policy,
    mobility: {
      ...policy.mobility,
      archetypes: policy.mobility!.archetypes.map((item) =>
        item.id === "beacon.chair-kind" ? { ...item, container: { open: true } } : item,
      ),
    },
    spaces: policy.spaces.map(({ denyEntry: _staffOnly, ...room }) => ({
      ...room,
      dark: true,
      ...(room.id === "beacon.hall" ? { lights: ["beacon.gallery"] } : {}),
      exits: room.exits.map((exit) => ({ ...exit, lit: exit.name === "up" })),
    })),
    entities: policy.entities.map((item) => ({
      ...item,
      ...(item.id === "beacon.hammer"
        ? { light: true, name: "Lantern", description: "A brass lantern." }
        : {}),
      ...(item.id === "beacon.axe-01" ? { discoverBy: "listen" } : {}),
      ...(item.id === "beacon.chair" ? { discoverBy: "touch" } : {}),
      ...(["beacon.desk", "beacon.chest"].includes(item.id) ? { group: "shapes" } : {}),
    })),
    standingSounds: [
      {
        id: "hum",
        spaceId: "beacon.tower",
        radius: 2,
        silentWhenBurningIn: ["beacon.hall", "beacon.gallery"],
        description: "A low hum.",
        stopped: "Silence.",
        returned: "The hum returns.",
      },
      // Two visitors hear 65 distinct changes in one act, past the 128-event replay window.
      ...Array.from({ length: 65 }, (_, i) => ({
        id: `can-${i}`,
        spaceId: "beacon.store",
        radius: 0,
        silentWhenBurningIn: ["beacon.store"],
        description: `Can ${i} rattles.`,
        stopped: `Can ${i} falls silent.`,
        returned: `Can ${i} rattles again.`,
      })),
    ],
  });
  source.resources[path] = bytes;
  source.manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
    await sha256Hex(bytes);
  const preview = await previewSeedProjection(source, { sha256: sha256Hex });
  if (!preview.ok) throw new Error(preview.error.message);
  source.manifest.expectedSeedProjectionHash = preview.value.actual;
  await writeFile(join(directory, "manifest.json"), encodeResource(source.manifest));
  for (const [name, bytes] of Object.entries(source.resources)) {
    const file = join(directory, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}
