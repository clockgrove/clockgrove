import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import type { PortalState } from "../components/catalog/index.js";
import { withEntities } from "../entity-list.js";
import { exactRecord, fail, literal, text } from "../spatial/parse.js";
import { portalInTransit } from "../spatial/portal.js";
import { createWorldState, type WorldEntity, type WorldState } from "../world.js";
import { type AuthoringDefinitions, authoredEntity } from "./entity.js";

export interface AuthoredPortal {
  readonly objectId: ObjectId;
  readonly action: "create" | "update" | "remove";
  readonly portal: PortalState | null;
}

export function applyPortalComponent(
  state: WorldState,
  change: AuthoredPortal,
): readonly WorldEntity[] {
  const host = state.entities.find((entity) => entity.objectId === change.objectId);
  if (!host || (host.lifecycle && host.lifecycle.status !== "active"))
    return fail("payload.id", "active portal host required");
  if (portalInTransit(state, change.objectId) !== undefined)
    return fail("payload.id", "portal is in use");
  if ((change.action === "create") === !!host.portal)
    return fail(
      "payload.id",
      change.action === "create" ? "portal already exists" : "portal does not exist",
    );
  if ((change.action === "remove") !== (change.portal === null))
    return fail("payload.portal", "portal state must match the declared action");
  const { portal: _old, ...physical } = host;
  return withEntities(state.entities, [
    [host.objectId, { ...physical, ...(change.portal ? { portal: change.portal } : {}) }],
  ]);
}

export function authoredPortal(
  state: WorldState,
  value: unknown,
  definitions: AuthoringDefinitions,
  action: "create" | "update" | "remove",
) {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "target",
    "action",
    "id",
    ...(action === "create" ? ["symbol"] : []),
    ...(action === "remove" ? [] : ["fromSpaceId", "toSpaceId"]),
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.target, "payload.target", "portal");
  literal(p.action, "payload.action", action);
  const opId = text(p.opId, "payload.opId");
  if (action === "create" && p.symbol !== null) text(p.symbol, "payload.symbol");
  const ref = (key: string) =>
    text(exactRecord(p[key], `payload.${key}`, ["id"]).id, `payload.${key}.id`);
  const objectId = decodeOpaqueId(
    action === "create" ? text(p.id, "payload.id") : ref("id"),
    "ObjectId",
  );
  const host = state.entities.find((entity) => entity.objectId === objectId);
  if ((action === "create") === !!host?.portal)
    return fail(
      "payload.id",
      action === "create" ? "portal already exists" : "portal does not exist",
    );
  const endpoint = (key: string) => {
    const id = ref(key);
    const root = definitions.spaceRegions?.[id];
    const regionId = state.spatialRegions?.some((r) => r.regionId === id) ? id : root;
    if (!regionId || !state.spatialRegions?.some((r) => r.regionId === regionId))
      return fail(
        `payload.${key}`,
        "a declared region or a space with one root region in this partition is required",
      );
    return { kind: "region" as const, regionId };
  };
  const portal: PortalState | null =
    action === "remove"
      ? null
      : {
          status: host?.portal?.status ?? "closed",
          endpoints: [endpoint("fromSpaceId"), endpoint("toSpaceId")],
        };
  if (!host && portal) {
    const archetypes = definitions.portalArchetypes ?? [];
    if (archetypes.length !== 1)
      return fail("payload.id", "new host requires a unique installed portal archetype");
    const object = {
      ...authoredEntity(
        state,
        {
          schemaVersion: 1,
          opId,
          action: "create",
          target: "entity",
          id: objectId,
          symbol: null,
          archetypeId: archetypes[0],
          spaceId: {
            id:
              portal.endpoints[0].kind === "region"
                ? portal.endpoints[0].regionId
                : ref("fromSpaceId"),
          },
          locationId: null,
        },
        definitions,
      ),
      portal,
    };
    createWorldState({ ...state, entities: [...state.entities, object] });
    return { type: "object.created" as const, payload: { object, quantityAdded: 0 } };
  }
  const change = { objectId, portal, action };
  createWorldState({ ...state, entities: applyPortalComponent(state, change) });
  return { type: "portal.authored" as const, payload: change };
}
