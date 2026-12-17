import type { ArtifactStore } from "@clockgrove/application";
import {
  decodeSceneConnectionAttachment,
  encodeSceneConnectionControl,
  type SceneConnectionAttachment,
  type ScenePerception,
  type ScenePerceptionGap,
  type SceneSpaceDescription,
} from "@clockgrove/contracts";
import type { HydratedWorldOwner } from "@clockgrove/persistence";
import type { SceneCueHint } from "./scene-cues.js";
import type { SceneSocket } from "./scene-delivery.js";
import type { SceneFeedStart } from "./scene-perceptions.js";
import type { PresenceRoom } from "./scene-presence.js";

export interface SceneFeedRequest {
  readonly cursor?: string;
  readonly start?: SceneFeedStart;
  readonly stored?: HydratedWorldOwner;
  readonly artifacts?: ArtifactStore;
  readonly describe: boolean;
  /** Presence needs only the anchor except on a roster read. */
  readonly presence?: boolean;
  /** A committed movement compares every visitor's anchor at this same position. */
  readonly presenceThrough?: bigint;
  readonly cues: readonly SceneCueHint[];
}

export interface SceneFeedResult {
  readonly room?: PresenceRoom;
  readonly cursor?: string;
  readonly start?: SceneFeedStart;
  readonly disabled?: true;
  readonly frames: readonly (ScenePerception | ScenePerceptionGap | SceneSpaceDescription)[];
}

export type SceneFeedReader<A> = (
  attachment: SceneConnectionAttachment,
  authority: A,
  request: SceneFeedRequest,
) => Promise<SceneFeedResult>;

/** Projection revisions and feed positions advance independently, even for an empty batch. */
export class SceneFeed {
  private start: SceneFeedStart | undefined;
  private readonly outstanding: string[] = [];

  constructor(private cursor?: string) {}

  request(cues: readonly SceneCueHint[], stored?: HydratedWorldOwner): SceneFeedRequest {
    return {
      describe: false,
      cues,
      ...(stored === undefined ? {} : { stored }),
      // The reader checks the cursor against its own authorized scope, independent of projection interest.
      ...(this.cursor === undefined ? {} : { cursor: this.cursor }),
      ...(this.start === undefined ? {} : { start: this.start }),
    };
  }

  acknowledge(cursor: string): void {
    const index = this.outstanding.indexOf(cursor);
    if (index !== -1) this.outstanding.splice(0, index + 1);
  }

  send(socket: SceneSocket, result: SceneFeedResult): boolean {
    // One full recovery window may be in flight. A silent receiver must reconnect
    // with its own last accepted record instead of accumulating a server queue.
    for (const frame of result.frames) {
      if (frame.type === "perception") {
        if (this.outstanding.length >= 128) return false;
        this.outstanding.push(frame.cursor);
      }
      socket.send(encodeSceneConnectionControl(frame));
    }
    this.start = result.start;
    this.cursor = result.cursor;
    const { perceptionCursor, ...stored } = decodeSceneConnectionAttachment(
      socket.deserializeAttachment(),
    );
    // Hibernation preserves this ordered socket. A new socket has only the client's resume hint.
    if (perceptionCursor !== this.cursor)
      socket.serializeAttachment(
        this.cursor === undefined ? stored : { ...stored, perceptionCursor: this.cursor },
      );
    return true;
  }
}
