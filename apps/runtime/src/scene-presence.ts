import {
  decodeSceneConnectionAttachment,
  encodeSceneConnectionControl,
  type SceneConnectionAttachment,
  type ScenePresence,
  type ScenePresenceActor,
} from "@clockgrove/contracts";
import { presenceTimer, retainWork } from "./database-work.js";
import { queuedPass } from "./play-metrics.js";
import type { SceneSocket } from "./scene-delivery.js";

// A text visitor can pause to read or compose a reply for five minutes before showing as away.
const awayAfterMs = 5 * 60 * 1000;

export interface PresenceRoom {
  readonly spaceId: string;
  readonly canSeeVisitors: boolean;
  readonly inhabitants: readonly ScenePresenceActor[];
}

type Visitor = Extract<ScenePresenceActor, { kind: "visitor" }>;
interface Connection {
  readonly id: string;
  lastAction: number;
  requested: boolean;
  visible?: Map<string, Visitor["status"]>;
  returns: number;
}

/** One SpaceDO, at most SCENE_SOCKET_BOUNDS.perSpace connections and one idle timer. */
export class ScenePresenceFeed {
  private readonly connected = new Map<SceneSocket, Connection>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private dirty = false;
  private nextScan?: ReturnType<typeof queuedPass>;
  private readonly moves: { through: bigint; pass: ReturnType<typeof queuedPass> }[] = [];

  private clearMoves() {
    for (const move of this.moves.splice(0)) move.pass.finish();
  }
  private waiting = new WeakSet<SceneSocket>();

  constructor(
    private readonly now: () => number,
    private readonly reader: () => (
      socket: SceneSocket,
      inhabitants: boolean,
      through?: bigint,
    ) => Promise<PresenceRoom | undefined>,
    private readonly background: (work: Promise<void>) => void,
    private readonly failed: (socket: SceneSocket, error: unknown) => void,
    private readonly residents: () => readonly SceneSocket[],
    private readonly expired: (socket: SceneSocket) => boolean,
    private readonly backpressure: (socket: SceneSocket) => void,
  ) {
    this.restore();
  }

  // Reconstruct the previous comparison only. The next delivery still reads every
  // resident through current membership, room and perception checks.
  private restore() {
    const hints: NonNullable<SceneConnectionAttachment["presence"]>[] = [];
    const subscriptions = new Map<Connection, string>();
    let due = Infinity;
    for (const socket of this.residents()) {
      const hint = decodeSceneConnectionAttachment(socket.deserializeAttachment()).presence;
      if (!hint) continue;
      hints.push(hint);
      const entry: Connection = {
        id: hint.id,
        lastAction: hint.lastAction,
        requested: false,
        returns: 0,
      };
      this.connected.set(socket, entry);
      if (hint.status === "active") due = Math.min(due, hint.lastAction + awayAfterMs);
      if (hint.subscription !== "none") entry.visible = new Map();
      if (hint.subscription === "visible") subscriptions.set(entry, hint.spaceId);
    }
    for (const [entry, spaceId] of subscriptions) {
      for (const hint of hints) {
        if (hint.spaceId === spaceId && hint.id !== entry.id)
          entry.visible?.set(hint.id, hint.status);
      }
    }
    if (subscriptions.size) this.schedule(due);
  }

  matches(socket: SceneSocket, id: string | undefined) {
    return id !== undefined && this.connected.get(socket)?.id === id;
  }

  join(socket: SceneSocket, id: string) {
    if (this.connected.get(socket)?.id === id) return;
    // The platform may restore an attachment after the owner was constructed.
    const hint = decodeSceneConnectionAttachment(socket.deserializeAttachment()).presence;
    let lastAction = hint?.id === id ? hint.lastAction : undefined;
    let returns = 0;
    for (const peer of this.connected.values()) {
      if (peer.id !== id) continue;
      lastAction = Math.max(lastAction ?? 0, peer.lastAction);
      returns = Math.max(returns, peer.returns);
    }
    const entry = {
      id,
      lastAction: lastAction ?? this.now(),
      requested: this.waiting.delete(socket),
      returns,
    };
    for (const [resident, peer] of this.connected) {
      if (peer.id !== id || peer.lastAction >= entry.lastAction) continue;
      peer.lastAction = entry.lastAction;
      this.saveActivity(resident, peer);
    }
    this.connected.set(socket, entry);
    if (hint?.id !== id || hint.lastAction !== entry.lastAction) this.saveActivity(socket, entry);
    this.changed();
  }

  // Activity survives hibernation even if there has never been a roster read.
  // Only an authorized comparison can change an existing subscription's view.
  private saveActivity(socket: SceneSocket, entry: Connection) {
    try {
      const attachment = decodeSceneConnectionAttachment(socket.deserializeAttachment());
      const previous = attachment.presence;
      socket.serializeAttachment({
        ...attachment,
        presence: {
          ...(previous?.id === entry.id
            ? previous
            : {
                id: entry.id,
                spaceId: attachment.audience.spaceId,
                status: "active",
                subscription: "none",
              }),
          lastAction: entry.lastAction,
        },
      });
    } catch (error) {
      this.failed(socket, error);
    }
  }

  leave(socket: SceneSocket) {
    this.waiting.delete(socket);
    if (this.connected.delete(socket)) this.changed();
  }

  reset() {
    this.connected.clear();
    this.clearMoves();
    this.dirty = true;
    if (this.running) this.nextScan ??= queuedPass();
    this.waiting = new WeakSet();
    clearTimeout(this.timer);
    this.restore();
  }

  acted(id: string, movementThrough: bigint | undefined) {
    const at = this.now();
    let present = false;
    for (const [socket, entry] of this.connected) {
      if (entry.id !== id) continue;
      // The timer's authorization may still be pending when an action ends the pause.
      if (at - entry.lastAction >= awayAfterMs && this.hasSubscribers()) entry.returns++;
      entry.lastAction = at;
      this.saveActivity(socket, entry);
      present = true;
    }
    if (!present) return;
    if (movementThrough !== undefined && this.hasSubscribers()) {
      // Match the scene feed's 128-event recovery window. Slow readers must
      // reconnect for a fresh roster rather than accumulating an unbounded log.
      if (this.moves.length >= 128) {
        this.clearMoves();
        for (const [socket, entry] of this.connected)
          if (entry.requested || entry.visible) this.backpressure(socket);
        return;
      }
      this.moves.push({ through: movementThrough, pass: queuedPass() });
    }
    this.changed();
  }

  async request(socket: SceneSocket) {
    const entry = this.connected.get(socket);
    if (!entry) {
      // Resume has installed its intent but has not finished authorization.
      this.waiting.add(socket);
      return;
    }
    entry.requested = true;
    await this.refresh();
  }

  private hasSubscribers() {
    return [...this.connected.values()].some((entry) => entry.requested || entry.visible);
  }

  private changed() {
    clearTimeout(this.timer);
    if (!this.hasSubscribers()) {
      this.clearMoves();
      this.nextScan?.finish();
      delete this.nextScan;
      this.dirty = false;
      return;
    }
    this.background(this.refresh());
  }

  // Only latest-state scans coalesce. Each committed move gets its own ordered comparison.
  private refresh() {
    this.dirty = true;
    this.nextScan ??= queuedPass();
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
      if (this.dirty) this.changed();
    });
    return this.running;
  }

  private async drain() {
    while (this.dirty || this.moves.length) {
      const move = this.moves[0];
      const pass = move?.pass ?? this.nextScan ?? queuedPass();
      if (move) this.nextScan?.finish();
      delete this.nextScan;
      try {
        await pass.run(() => retainWork(this.scan(move)));
      } finally {
        pass.finish();
      }
    }
  }

  private async scan(move: (typeof this.moves)[number] | undefined) {
    const through = move?.through;
    this.dirty = false;
    const read = this.reader();
    const rooms = new Map<SceneSocket, PresenceRoom>();
    for (const [socket, entry] of this.connected) {
      if (through === undefined && this.dirty) break;
      const room = await read(socket, through === undefined && entry.requested, through);
      if (room && this.connected.get(socket) === entry) rooms.set(socket, room);
    }
    if (through === undefined ? this.dirty : move !== this.moves[0]) return;
    // An earlier resident may have expired while we authorized a later one.
    for (const socket of rooms.keys())
      if (!this.connected.has(socket) || this.expired(socket)) rooms.delete(socket);
    if (through !== undefined) {
      if (move !== this.moves[0]) return;
      this.moves.shift();
      if ([...this.connected.values()].some((entry) => entry.requested)) {
        this.dirty = true;
        if (!this.moves.length) this.nextScan ??= queuedPass();
      }
    }
    const at = this.now();
    let due = Infinity;
    const visitors = new Map<string, Map<string, Visitor>>();
    const returns = new Map<string, number>();
    for (const [socket, room] of rooms) {
      const entry = this.connected.get(socket)!;
      const { id, lastAction } = entry;
      returns.set(id, entry.returns);
      entry.returns = 0;
      const idleMs = Math.max(0, at - lastAction);
      const status = idleMs >= awayAfterMs ? "away" : "active";
      if (status === "active") due = Math.min(due, lastAction + awayAfterMs);
      const local = visitors.get(room.spaceId) ?? new Map<string, Visitor>();
      local.set(id, { kind: "visitor", id, name: id, status, idleMs });
      visitors.set(room.spaceId, local);
    }
    for (const [socket, room] of rooms) {
      const entry = this.connected.get(socket)!;
      const local = visitors.get(room.spaceId)!;
      try {
        if (this.expired(socket)) continue;
        const subscribed = (through === undefined && entry.requested) || entry.visible;
        const attachment = decodeSceneConnectionAttachment(socket.deserializeAttachment());
        socket.serializeAttachment({
          ...attachment,
          presence: {
            id: entry.id,
            spaceId: room.spaceId,
            lastAction: entry.lastAction,
            status: local.get(entry.id)!.status,
            subscription: !subscribed ? "none" : room.canSeeVisitors ? "visible" : "hidden",
          },
        });
        if (!subscribed) continue;
        const visible = new Map(room.canSeeVisitors ? local : undefined);
        visible.delete(entry.id);
        this.send(socket, entry, room, visible, returns, through === undefined && entry.requested);
      } catch (error) {
        this.failed(socket, error);
      }
    }
    this.schedule(due);
  }

  private schedule(due: number) {
    clearTimeout(this.timer);
    if (Number.isFinite(due))
      this.timer = setTimeout(
        () => presenceTimer(() => this.changed()),
        Math.max(0, due - this.now()),
      );
  }

  private send(
    socket: SceneSocket,
    entry: Connection,
    room: PresenceRoom,
    visible: Map<string, Visitor>,
    returns: Map<string, number>,
    roster: boolean,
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
    if (entry.visible && room.canSeeVisitors) {
      for (const id of entry.visible.keys()) if (!visible.has(id)) event(id, "left");
      for (const [id, visitor] of visible) {
        let before = entry.visible.get(id);
        if (!before) {
          event(id, "arrived");
          continue;
        }
        for (let remaining = returns.get(id) ?? 0; remaining > 0; remaining--) {
          if (before === "active") event(id, "away");
          event(id, "back");
          before = "active";
        }
        if (before !== visitor.status) event(id, visitor.status === "active" ? "back" : "away");
      }
    }
    entry.visible = new Map([...visible].map(([id, visitor]) => [id, visitor.status]));
    if (roster) {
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
