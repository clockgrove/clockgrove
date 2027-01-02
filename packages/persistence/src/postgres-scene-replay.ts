import type { BroughtThing } from "@clockgrove/application";
import type { contentFor } from "./postgres-pack-content.js";
import { record, text } from "./postgres-world-command.js";

export interface RecognitionHint {
  partition: string;
  pack: string;
  entry: string;
  undone: string | null;
  sequence: string;
}

// When the owner knows this installation, skip replay in unconditionally lit rooms.
const mayNeedRecognition = `(installation.content_hash IS DISTINCT FROM ($11::jsonb->>'pack')
  OR ($11::jsonb->'dark') IS NULL OR ($11::jsonb->'dark') ? room.anchor)`;

// The start already contains the physical state. Only a matching visit can extend it.
const hint = "($11::jsonb->'recognition')";
export const sceneReplaySql = `CASE WHEN ${mayNeedRecognition}
  AND head.partition_id=${hint}->>'partition'
  AND installation.content_hash=${hint}->>'pack'
  AND recognition.visit->>'event_id'=${hint}->>'entry'
  AND (recognition.visit->>'undone') IS NOT DISTINCT FROM (${hint}->>'undone')
  AND (${hint}->>'sequence')::bigint <= state.covered_head_sequence
THEN jsonb_build_object(
  'from',${hint}->>'sequence',
  'events',clockgrove.look_replay($1,$2,$3,head.partition_id,$4,$5,$6,
    (${hint}->>'sequence')::bigint,state.covered_head_sequence,$7),
  'withdrawn',ARRAY(SELECT payload->>'objectId' FROM clockgrove.events
    WHERE tenant_id=head.tenant_id AND world_id=$2 AND timeline_id=$3 AND event_type='visitor.withdrawn')
) END`;

/** Delay decoding the event bytes until the caller actually needs a recognition fold. */
export function decodeSceneReplay(
  value: unknown,
  content: Awaited<ReturnType<typeof contentFor>>,
  brought: BroughtThing[],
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
  return {
    from: BigInt(text(scene, "from")),
    facts: structuredClone(content.facts),
    brought,
    withdrawn: new Set<string>(withdrawn),
    events: (from: bigint) => sceneEvents(events, from),
  };
}

export function* sceneEvents(events: unknown, from: bigint) {
  if (!Array.isArray(events)) throw new TypeError("Missing scene events");
  for (const item of events) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string")
      throw new TypeError("Invalid scene event");
    const sequence = BigInt(item[0]);
    if (sequence >= from)
      yield { sequence, bytes: Uint8Array.from(atob(item[1]), (char) => char.charCodeAt(0)) };
  }
}
