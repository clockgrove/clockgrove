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
import type { LiveCues, SceneCueHint } from "./scene-cues.js";
import type { SceneSocket } from "./scene-delivery.js";
import type { SceneFeedStart } from "./scene-perceptions.js";
import type { PresenceRoom } from "./scene-presence.js";

/** One recovery window in docs/protocols/perception-feed.md. */
export const SCENE_FEED_WINDOW = 128;

export interface SceneFeedRequest {
  readonly cursor?: string;
  /**
   * Read after this partition sequence instead of `cursor`, with no replay window: a shared guest's
   * MCP read (issue 1761), whose place the server keeps, reports everything since its last call.
   */
  readonly after?: bigint;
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
  /** A shared guest's read (`after`): its own acts in the world's words, oldest first. */
  readonly acts?: readonly string[];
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
  private more = false;

  /** `liveFrom` is the first of the owner's live cues this connection was there for. */
  constructor(
    private cursor?: string,
    private readonly liveFrom = 0,
  ) {}

  request(cues: LiveCues, stored?: HydratedWorldOwner): SceneFeedRequest {
    return {
      describe: false,
      cues: cues.since(this.liveFrom),
      ...(stored === undefined ? {} : { stored }),
      // The reader checks the cursor against its own authorized scope, independent of projection interest.
      ...(this.cursor === undefined ? {} : { cursor: this.cursor }),
      ...(this.start === undefined ? {} : { start: this.start }),
    };
  }

  acknowledge(cursor: string): boolean {
    const index = this.outstanding.indexOf(cursor);
    if (index === -1) return false;
    this.outstanding.splice(0, index + 1);
    return this.more && !this.outstanding.length;
  }

  send(socket: SceneSocket, result: SceneFeedResult): boolean {
    // Replay private bursts from the journal on acknowledgement. Never cache an
    // unsent tail or advance the attachment past the last delivered perception.
    const hasHearings = result.frames.some(
      (frame) => frame.type === "perception" && frame.resolverVersion === "visitor-hearing@1",
    );
    this.more = false;
    for (const frame of result.frames) {
      if (frame.type === "perception") {
        if (this.outstanding.length >= SCENE_FEED_WINDOW) {
          if (!hasHearings) return false;
          this.more = true;
          break;
        }
        this.outstanding.push(frame.cursor);
      }
      socket.send(encodeSceneConnectionControl(frame));
    }
    this.start = this.more ? undefined : result.start;
    this.cursor = this.more ? this.outstanding.at(-1) : result.cursor;
    const { perceptionCursor, morePerceptions, ...stored } = decodeSceneConnectionAttachment(
      socket.deserializeAttachment(),
    );
    // Hibernation preserves this ordered socket. A new socket has only the client's resume hint.
    // Only a cut page is continued by its acknowledgement after memory loss.
    if (perceptionCursor !== this.cursor || (morePerceptions === true) !== this.more)
      socket.serializeAttachment({
        ...stored,
        ...(this.cursor === undefined ? {} : { perceptionCursor: this.cursor }),
        ...(this.more ? { morePerceptions: true as const } : {}),
      });
    return true;
  }
}
