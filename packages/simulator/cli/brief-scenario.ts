import { actorId, FRAME, landmarkId, PLAYER } from "./brief-pack.js";
import type { NamedBrief } from "./commands/brief.js";

export function briefScenario(brief: NamedBrief, pack: { id: string; version: string }) {
  const steps: unknown[] = [];
  let now = 0n;
  let moves = 0;
  const positions = new Map<string, bigint[]>();
  const origin = Array<bigint>(brief.view.dimension === "2d" ? 2 : 3).fill(0n);
  const move = (id: string, coordinates: bigint[], key: string) => {
    const before = positions.get(id) ?? origin;
    const distance = coordinates.reduce(
      (sum, coordinate, index) =>
        sum +
        (coordinate > before[index]! ? coordinate - before[index]! : before[index]! - coordinate),
      0n,
    );
    if (distance === 0n) return;
    // Match the domain fixed-point bound (packages/domain/src/spatial/parse.ts).
    const maximumSpeed = 1n << 47n;
    const requestedSpeed = (distance + 1n) * 1000n;
    const speed = requestedSpeed > maximumSpeed ? maximumSpeed : requestedSpeed;
    steps.push({
      kind: "command",
      key,
      type: "movement.start",
      version: 1,
      payload: {
        objectId: id,
        destination: { kind: "pose", pose: { frameId: FRAME, frameVersion: 1, coordinates } },
        unitsPerSecond: speed,
      },
    });
    now += (distance * 1000n + speed - 1n) / speed;
    steps.push({ kind: "advance", key: `${key}-arrive`, mode: "fast-forward", to: now });
    positions.set(id, coordinates);
    moves++;
  };
  for (const [index, id] of brief.path.reaches.entries()) {
    const landmark = brief.landmarks.find((item) => item.id === id)!;
    move(PLAYER, landmark.at!.map(BigInt), `path-${index + 1}`);
  }
  for (const [chapter, quest] of brief.quest.entries()) {
    for (const [cue, id] of quest.cues.entries()) {
      const landmark = brief.landmarks.find((item) => item.id === id)!;
      const coordinates = landmark.at!.map(BigInt);
      move(PLAYER, coordinates, `quest-${chapter + 1}-cue-${cue + 1}-player`);
      for (const [wake, sourceId] of quest.wakes.entries()) {
        const index = brief.actors.findIndex((item) => item.id === sourceId);
        move(actorId(index), coordinates, `quest-${chapter + 1}-cue-${cue + 1}-actor-${wake + 1}`);
      }
    }
  }
  steps.push({ kind: "advance", key: "settle-cues", mode: "fast-forward", to: now + 60000n });
  steps.push({
    kind: "command",
    key: "quest-complete",
    type: "world.weather.set",
    version: 2,
    payload: { rainIntensity: 0 },
  });
  return {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "quest",
    pack,
    steps,
    assertions: [
      {
        id: "cue-visits-complete",
        kind: "eventCount",
        run: "main",
        eventType: "movement.completed",
        operator: "eq",
        value: moves,
      },
      {
        id: "quest-complete",
        kind: "path",
        run: "main",
        path: ["commands", { key: "step", equals: "quest-complete" }, "outcome", "status"],
        operator: "eq",
        value: "accepted",
      },
    ],
  };
}

export function briefSidecars(brief: NamedBrief) {
  const origin = Array<number>(brief.view.dimension === "2d" ? 2 : 3).fill(0);
  const places = brief.landmarks.map((entry, index) => ({
    id: landmarkId(index),
    sourceId: entry.id,
    at: entry.at,
    roles: entry.roles,
    sentence: entry.sentence,
  }));
  const objects = places.map((place) => ({
    ...place,
    state: "idle",
    collider: { kind: "box", size: origin.map(() => 1), at: place.at },
    soundEmitter: { mode: "silent", at: place.at, direction: brief.sound },
  }));
  const identities = [
    { id: PLAYER, sourceId: brief.player.id, at: origin },
    ...brief.actors.map((entry, index) => ({ id: actorId(index), sourceId: entry.id, at: origin })),
  ];
  return {
    "brief.json": brief,
    "map.json": {
      format: "clockgrove.brief-map/1",
      id: "brief.map",
      view: brief.view,
      places,
      objects,
      actors: identities,
      path: brief.path,
      quest: brief.quest,
    },
    "presentation.json": {
      format: "clockgrove.graybox/1",
      bindings: [...identities, ...places].map((entry) => ({
        id: entry.id,
        at: entry.at,
        placeholder: "box",
      })),
    },
    "dialogue.json": {
      format: "clockgrove.scripted-talk/1",
      mode: "scripted",
      actors: brief.actors.map((entry, index) => ({
        id: actorId(index),
        sourceId: entry.id,
        lines: [entry.sentence || entry.personality || entry.id],
      })),
      quest: brief.quest.map((entry, index) => ({
        id: `quest-${index + 1}`,
        when: entry.when,
        wakes: entry.wakes,
        cues: entry.cues,
        lines: entry.wakes.map((sourceId) => ({
          actor: actorId(brief.actors.findIndex((actor) => actor.id === sourceId)),
          text: entry.when || sourceId,
        })),
      })),
    },
  };
}
