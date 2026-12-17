import {
  encodeSceneConnectionControl,
  type ScenePresence,
  type ScenePresenceActor,
} from "@clockgrove/contracts";
import type { SceneSocket } from "./scene-delivery.js";

// A text visitor can pause to read or compose a reply for five minutes before showing as away.
const awayAfterMs = 5 * 60 * 1000;

export interface PresenceRoom {
  readonly spaceId: string;
  readonly inhabitants: readonly ScenePresenceActor[];
}

type Visitor = Extract<ScenePresenceActor, { kind: "visitor" }>;
interface Connection {
  readonly id: string;
  lastAction: number;
  requested: boolean;
  visible?: Map<string, Visitor>;
}

/** One SpaceDO, at most SCENE_SOCKET_BOUNDS.perSpace connections and one idle timer. */
export class ScenePresenceFeed {
  private readonly connected = new Map<SceneSocket, Connection>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private dirty = false;

  constructor(
    private readonly now: () => number,
    private readonly reader: () => (
      socket: SceneSocket,
      inhabitants: boolean,
    ) => Promise<PresenceRoom | undefined>,
    private readonly background: (work: Promise<void>) => void,
    private readonly failed: (socket: SceneSocket, error: unknown) => void,
  ) {}

  matches(socket: SceneSocket, id: string | undefined) {
    return id !== undefined && this.connected.get(socket)?.id === id;
  }

  join(socket: SceneSocket, id: string) {
    if (this.connected.get(socket)?.id === id) return;
    const peer = [...this.connected.values()].find((entry) => entry.id === id);
    this.connected.set(socket, {
      id,
      lastAction: peer?.lastAction ?? this.now(),
      requested: false,
    });
    this.changed();
  }

  leave(socket: SceneSocket) {
    if (this.connected.delete(socket)) this.changed();
  }

  reset() {
    this.connected.clear();
    this.dirty = true;
    clearTimeout(this.timer);
  }

  acted(id: string) {
    const at = this.now();
    let present = false;
    for (const entry of this.connected.values()) {
      if (entry.id !== id) continue;
      entry.lastAction = at;
      present = true;
    }
    if (present) this.changed();
  }

  async request(socket: SceneSocket) {
    const entry = this.connected.get(socket);
    if (!entry) return;
    entry.requested = true;
    await this.refresh();
  }

  private changed() {
    clearTimeout(this.timer);
    if (this.running) this.dirty = true;
    if ([...this.connected.values()].some((entry) => entry.requested || entry.visible))
      this.background(this.refresh());
  }

  // Coalesce changes while authorizing. Never send a cut across a concurrent move or close.
  private refresh() {
    this.dirty = true;
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
      if (this.dirty) this.changed();
    });
    return this.running;
  }

  private async drain() {
    while (this.dirty) {
      this.dirty = false;
      const read = this.reader();
      const rooms = new Map<SceneSocket, PresenceRoom>();
      for (const [socket, entry] of this.connected) {
        if (this.dirty) break;
        const room = await read(socket, entry.requested);
        if (room && this.connected.get(socket) === entry) rooms.set(socket, room);
      }
      if (this.dirty) continue;
      const at = this.now();
      let due = Infinity;
      const visitors = new Map<string, Map<string, Visitor>>();
      for (const [socket, room] of rooms) {
        const { id, lastAction } = this.connected.get(socket)!;
        const idleMs = Math.max(0, at - lastAction);
        const status = idleMs >= awayAfterMs ? "away" : "active";
        if (status === "active") due = Math.min(due, lastAction + awayAfterMs);
        const local = visitors.get(room.spaceId) ?? new Map<string, Visitor>();
        local.set(id, { kind: "visitor", id, name: id, status, idleMs });
        visitors.set(room.spaceId, local);
      }
      for (const [socket, room] of rooms) {
        const entry = this.connected.get(socket)!;
        if (!entry.requested && !entry.visible) continue;
        const visible = new Map(visitors.get(room.spaceId));
        visible.delete(entry.id);
        try {
          this.send(socket, entry, room, visible);
        } catch (error) {
          this.failed(socket, error);
        }
      }
      clearTimeout(this.timer);
      if (Number.isFinite(due))
        this.timer = setTimeout(() => this.changed(), Math.max(0, due - this.now()));
    }
  }

  private send(
    socket: SceneSocket,
    entry: Connection,
    room: PresenceRoom,
    visible: Map<string, Visitor>,
  ) {
    const event = (id: string, event: ScenePresence["event"]) =>
      socket.send(
        encodeSceneConnectionControl({
          protocolVersion: 1,
          type: "presence",
          kind: "visitor",
          id,
          name: id,
          event,
        }),
      );
    if (entry.visible) {
      for (const id of entry.visible.keys()) if (!visible.has(id)) event(id, "left");
      for (const [id, visitor] of visible) {
        const before = entry.visible.get(id);
        if (!before) event(id, "arrived");
        else if (before.status !== visitor.status)
          event(id, visitor.status === "active" ? "back" : "away");
      }
    }
    entry.visible = visible;
    if (entry.requested) {
      socket.send(
        encodeSceneConnectionControl({
          protocolVersion: 1,
          type: "who_is_here_result",
          actors: [...room.inhabitants, ...visible.values()],
        }),
      );
      entry.requested = false;
    }
  }
}
