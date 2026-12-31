import {
  livingDoor,
  livingLook,
  lookAsVisitor,
  playerMap,
  type VisitorMap,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalExecuteRequest } from "../journal.js";
import { visitorView } from "../visitor/bodies.js";
import { VISITOR_SENSE } from "../visitor/events.js";
import type { FasteningPayload } from "../visitor/families.list.js";
import { followingEvent } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";

/** Record sight at the act, while the listener roster and the view before the act are still locked. */
export function withDoorWitnesses(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  base: VisitorMap | undefined,
  append: WorldCommandAppend,
): WorldCommandAppend {
  if (
    !base?.fastenings?.length ||
    !locked.visitorListeners?.length ||
    append.outcome !== "committed"
  )
    return append;
  const changes = append.events.flatMap((event) => {
    if (event.type === "visitor.fastening") {
      const { latch } = event.payload as FasteningPayload;
      return latch ? [{ id: latch.id, actor: event.attribution.personaId }] : [];
    }
    if (event.type !== "fastenings.opened") return [];
    const opening = decodeCanonicalNode(
      (event.payload as { kernelEvent: unknown }).kernelEvent,
    ) as { payload: { ids: string[] } };
    return opening.payload.ids.map((id) => ({ id, actor: undefined }));
  });
  if (!changes.length) return append;
  const state = locked.live?.found?.state() ?? locked.document.state;
  const events = [...append.events];
  for (const listener of locked.visitorListeners) {
    const policy = playerMap(base, state, listener);
    if (!visitorBodySenses(policy).includes("hearing")) continue;
    const { principalId, worldMembershipId, personaId } = listener;
    const ids = new Set(
      changes.filter((change) => change.actor !== personaId).map((change) => change.id),
    );
    if (!ids.size) continue;
    const { anchor, senses, possessions } = visitorView(state, listener, locked.brought ?? []);
    if (!anchor) continue;
    const observer = { personaId, senses };
    const view = lookAsVisitor(policy, anchor, state, possessions, observer);
    if (!view.ok) continue;
    const scene = livingLook({ state, view, sight: { policy, anchor, possessions, observer } });
    if (scene.lighting.light === "dark") continue;
    const visible =
      scene.ways.some(({ name }) => {
        const door = livingDoor(policy, state, view.spaceId, name)?.fastening;
        return door && ids.has(door.id);
      }) ||
      base.fastenings.some(({ id, on, to }) => {
        if (!ids.has(id) || to || !("entityId" in on)) return false;
        const item = visitorItemById(policy, on.entityId);
        return item && scene.shown.get(on.entityId)?.id === visitorHandle(policy, item);
      });
    if (visible)
      events.push(
        followingEvent(
          request,
          events,
          VISITOR_SENSE,
          { kind: "door-seen", principalId, worldMembershipId, personaId },
          { simulationTime: events.at(-1)!.simulationTime, privacyClass: "operator_evidence" },
        ),
      );
  }
  return { ...append, events };
}
