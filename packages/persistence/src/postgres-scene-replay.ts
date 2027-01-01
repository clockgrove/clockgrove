import {
  BIRTH_VERSION,
  type BroughtThing,
  type RuntimeAuthorizationScope,
  type StoredBirth,
} from "@clockgrove/application";
import type { contentFor } from "./postgres-pack-content.js";
import { record, text } from "./postgres-world-command.js";
import {
  decodeBirthRows,
  decodeSharedBirth,
  resolveBirthResources,
  sharedBirthSql,
} from "./postgres-world-provisioning.js";

const where =
  "tenant_id=head.tenant_id AND world_id=head.world_id AND timeline_id=head.timeline_id AND birth_version=" +
  BIRTH_VERSION;
const rows = (
  table: string,
  order: string,
  extra = "",
) => `(SELECT coalesce(jsonb_agg(to_jsonb(r)${extra} ORDER BY ${order}), '[]')
    FROM clockgrove_birth.${table} r WHERE ${where})`;

// When the owner knows this installation, skip replay in unconditionally lit rooms.
const mayNeedRecognition = `(installation.content_hash IS DISTINCT FROM ($11::jsonb->>'pack')
  OR ($11::jsonb->'dark') IS NULL OR ($11::jsonb->'dark') ? room.anchor)`;

/** Replay inputs for a live player look. The seed hash guards reuse of the world's immutable birth. */
export const sceneReplaySql = `CASE WHEN EXISTS (
  SELECT FROM clockgrove.partition_state_rows body
  WHERE body.tenant_id=head.tenant_id AND body.timeline_id=head.timeline_id AND body.partition_id=head.partition_id
    AND body.collection='visitor' AND body.row_key<>$8
) AND ${mayNeedRecognition} THEN jsonb_build_object(
  'events',clockgrove.look_replay($1,$2,$3,head.partition_id,$4,$5,$6,state.covered_head_sequence,$7),
  'withdrawn',ARRAY(SELECT payload->>'objectId' FROM clockgrove.events
    WHERE tenant_id=head.tenant_id AND world_id=$2 AND timeline_id=$3 AND event_type='visitor.withdrawn'),
  'hash',birth.seed_projection_hash,
  'origin',CASE WHEN birth.seed_projection_hash IS DISTINCT FROM ($11::jsonb->>'birth') THEN jsonb_build_object(
    'header',to_jsonb(birth) || jsonb_build_object('simulation_epoch',birth.simulation_epoch::text),
    'rows',CASE WHEN birth.birth_key IS NULL THEN jsonb_build_array(
      ${rows("birth_state_sections", "section")},
      ${rows("birth_space_state", "element_kind, ordinal")},
      ${rows("birth_schedules", "ordinal")},
      ${rows("birth_random_streams", "stream_name", " || jsonb_build_object('draws',draws::text)")},
      ${rows("birth_cognitive_seed_refs", "ordinal")}
    ) ELSE (SELECT ${sharedBirthSql} FROM clockgrove_birth.pack_births shared
      WHERE shared.tenant_id=head.tenant_id AND shared.pack_id=birth.pack_id AND shared.pack_version=birth.pack_version)
    END) END
) END`;

type Origin = { hash: string; birth: StoredBirth };
const key = ({ tenantId, worldId, timelineId }: RuntimeAuthorizationScope) =>
  JSON.stringify([tenantId, worldId, timelineId]);
// Keep only immutable origins, with the same capacity as the pack cache.
const origins = new Map<string, Origin>();

/** Pin the exact object across the statement, even when another request evicts it. */
export function heldSceneBirth(scope: RuntimeAuthorizationScope) {
  return origins.get(key(scope));
}

function readOrigin(
  value: unknown,
  scope: RuntimeAuthorizationScope,
  content: Awaited<ReturnType<typeof contentFor>>,
) {
  const origin = record(value, "scene origin");
  const header = record(origin.header, "scene birth");
  const rows = origin.rows;
  const birth =
    header.birth_key !== null
      ? decodeSharedBirth(scope.tenantId, header, rows)
      : decodeBirthRows(header, ...birthRows(rows));
  const result = {
    hash: birth.seedProjectionHash,
    birth: { birth, ...resolveBirthResources(content.resources, birth) },
  };
  origins.set(key(scope), result);
  if (origins.size > 8) origins.delete(origins.keys().next().value!);
  return result;
}

function birthRows(value: unknown): [unknown[], unknown[], unknown[], unknown[], unknown[]] {
  if (!Array.isArray(value) || value.length !== 5 || !value.every(Array.isArray))
    throw new TypeError("Missing birth rows");
  return value as [unknown[], unknown[], unknown[], unknown[], unknown[]];
}

/** Delay decoding the event bytes until the caller actually needs a recognition fold. */
export function decodeSceneReplay(
  value: unknown,
  scope: RuntimeAuthorizationScope,
  content: Awaited<ReturnType<typeof contentFor>>,
  brought: BroughtThing[],
  held: Origin | undefined,
) {
  if (value === null) return undefined;
  const scene = record(value, "scene replay");
  const { events, withdrawn } = scene;
  if (events === null) return undefined;
  if (
    !Array.isArray(events) ||
    !Array.isArray(withdrawn) ||
    !withdrawn.every((id) => typeof id === "string")
  )
    throw new TypeError("Missing scene replay");
  const hash = text(scene, "hash");
  const origin = held?.hash === hash ? held : readOrigin(scene.origin, scope, content);
  if (origin.hash !== hash) throw new TypeError("Wrong scene birth");
  return {
    facts: structuredClone(content.facts),
    brought,
    withdrawn: new Set<string>(withdrawn),
    async readBirth() {
      return origin.birth;
    },
    *events(from: bigint) {
      for (const item of events) {
        if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string")
          throw new TypeError("Invalid scene event");
        const sequence = BigInt(item[0]);
        if (sequence >= from)
          yield { sequence, bytes: Uint8Array.from(atob(item[1]), (char) => char.charCodeAt(0)) };
      }
    },
  };
}
