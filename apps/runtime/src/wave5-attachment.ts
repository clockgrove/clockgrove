import { decodeSceneConnectionAttachment } from "@clockgrove/contracts";
import type { SceneSocket } from "./scene-delivery.js";

export async function qualifyAttachment(
  type: "wave5:open" | "wave5:save" | "wave5:verify",
  socket: SceneSocket,
  attachmentId: string | undefined,
  instance: string,
  worker: string | undefined,
  resume: () => Promise<void>,
): Promise<boolean> {
  const stored = decodeSceneConnectionAttachment(socket.deserializeAttachment());
  if (
    !attachmentId ||
    !worker ||
    stored.acknowledgedRevision === null ||
    !stored.acknowledgedAudienceHash
  )
    return false;
  if (type !== "wave5:open") await resume();
  // A fanout frame cannot substitute for the version observed after this resume.
  const current = decodeSceneConnectionAttachment(socket.deserializeAttachment());
  if (current.acknowledgedRevision !== stored.acknowledgedRevision) return false;
  socket.send(
    JSON.stringify({
      type,
      revision: String(current.acknowledgedRevision),
      connectionVersion: current.connectionVersion,
      attachmentId,
      instance,
      worker,
    }),
  );
  return true;
}
