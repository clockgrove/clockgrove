import {
  decodeSceneConnectionAttachment,
  type SceneConnectionAttachment,
} from "@clockgrove/contracts";
import type { SceneSocket } from "./scene-delivery.js";

const slot = "wave5-scene-attachment";
interface SavedAttachment {
  id: string;
  instanceId: string;
  state: Pick<
    SceneConnectionAttachment,
    | "principalId"
    | "audience"
    | "acknowledgedRevision"
    | "acknowledgedAudienceHash"
    | "connectionVersion"
  >;
}

export async function qualifyAttachment(
  type: "wave5:save" | "wave5:restore" | "wave5:verify",
  socket: SceneSocket,
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
  },
  instanceId: string,
  resume: () => Promise<void>,
): Promise<boolean> {
  let attachment = decodeSceneConnectionAttachment(socket.deserializeAttachment());
  let attachmentId: string | undefined;
  let restarted: boolean | undefined;
  if (type === "wave5:restore") {
    const saved = await storage.get<SavedAttachment>(slot);
    if (
      !saved ||
      attachment.acknowledgedRevision !== null ||
      attachment.connectionVersion !== 1 ||
      saved.state.principalId !== attachment.principalId ||
      JSON.stringify(saved.state.audience) !== JSON.stringify(attachment.audience)
    )
      return false;
    // Authentication and current restrictions always come from the new admission.
    attachment = decodeSceneConnectionAttachment({ ...attachment, ...saved.state });
    socket.serializeAttachment(attachment);
    attachmentId = saved.id;
    restarted = saved.instanceId !== instanceId;
  }
  const {
    principalId,
    audience,
    acknowledgedRevision,
    acknowledgedAudienceHash,
    connectionVersion,
  } = attachment;
  if (acknowledgedRevision === null || connectionVersion !== 1) return false;
  if (type === "wave5:save") {
    attachmentId = crypto.randomUUID();
    await storage.put<SavedAttachment>(slot, {
      id: attachmentId,
      instanceId,
      state: {
        principalId,
        audience,
        acknowledgedRevision,
        connectionVersion,
        ...(acknowledgedAudienceHash === undefined ? {} : { acknowledgedAudienceHash }),
      },
    });
  }
  await resume();
  // A fanout frame cannot substitute for the version observed after this resume.
  const current = decodeSceneConnectionAttachment(socket.deserializeAttachment());
  if (current.acknowledgedRevision !== acknowledgedRevision) return false;
  socket.send(
    JSON.stringify({
      type,
      revision: String(acknowledgedRevision),
      connectionVersion: current.connectionVersion,
      attachmentId,
      restarted,
    }),
  );
  return true;
}
