import { fixedPoint, movementCompletionTime } from "@clockgrove/domain";
import { SCENARIO_LIMITS } from "../src/scenario/document.js";
import { actorId, briefTalkLine, FRAME, landmarkId, PLAYER } from "./brief-pack.js";
import type { NamedBrief } from "./commands/brief.js";

export function briefScenario(brief: NamedBrief, pack: { id: string; version: string }) {
  const steps: unknown[] = [];
  const wakes: unknown[] = [];
  let now = 0n;
  let moves = 0;
  const positions = new Map<string, bigint[]>();
  const origin = Array<bigint>(brief.view.dimension === "2d" ? 2 : 3).fill(0n);
  const visit = (actors: { id: string; key: string }[], coordinates: bigint[], key: string) => {
    const startedAt = now;
    for (const actor of actors) {
      const before = positions.get(actor.id) ?? origin;
      const distance = coordinates.reduce(
        (sum, coordinate, index) =>
          sum +
          (coordinate > before[index]! ? coordinate - before[index]! : before[index]! - coordinate),
        0n,
      );
      if (distance === 0n) continue;
      // Match the domain fixed-point bound (packages/domain/src/spatial/parse.ts).
      const maximumSpeed = 1n << 47n;
      const requestedSpeed = (distance + 1n) * 1000n;
      const speed = requestedSpeed > maximumSpeed ? maximumSpeed : requestedSpeed;
      steps.push({
        kind: "command",
        key: actor.key,
        type: "movement.start",
        version: 1,
        payload: {
          objectId: actor.id,
          destination: { kind: "pose", pose: { frameId: FRAME, frameVersion: 1, coordinates } },
          unitsPerSecond: speed,
        },
      });
      // Each native command observes its completed journey; the cue advances only after all starts.
      now = movementCompletionTime({
        waypoints: [before.map(fixedPoint), coordinates.map(fixedPoint)],
        startTime: now,
        speed: { kind: "constant-units-per-second", unitsPerSecond: fixedPoint(speed) },
      });
      positions.set(actor.id, coordinates);
      moves++;
    }
    if (now === startedAt) return;
    steps.push({ kind: "advance", key: `${key}-arrive`, mode: "fast-forward", to: now });
  };
  for (const [index, id] of brief.path.reaches.entries()) {
    const landmark = brief.landmarks.find((item) => item.id === id)!;
    const key = `path-${index + 1}`;
    visit([{ id: PLAYER, key }], landmark.at!.map(BigInt), key);
  }
  for (const [chapter, quest] of brief.quest.entries()) {
    const participants = quest.wakes.map((sourceId, wake) => {
      const id = actorId(brief.actors.findIndex((item) => item.id === sourceId));
      const key = `quest-${chapter + 1}-wake-${wake + 1}`;
      const line = briefTalkLine(quest.when, sourceId);
      steps.push({ kind: "ask", key, actor: id, question: line });
      wakes.push({
        step: key,
        actor: id,
        question: line,
        mode: "cognitive",
        answer: line,
        cited: [],
        withheld: [],
      });
      return { id, key: `actor-${wake + 1}` };
    });
    for (const [cue, id] of quest.cues.entries()) {
      const landmark = brief.landmarks.find((item) => item.id === id)!;
      const key = `quest-${chapter + 1}-cue-${cue + 1}`;
      visit(
        [
          { id: PLAYER, key: `${key}-player` },
          ...participants.map((actor) => ({ id: actor.id, key: `${key}-${actor.key}` })),
        ],
        landmark.at!.map(BigInt),
        key,
      );
    }
  }
  steps.push({ kind: "advance", key: "settle-cues", mode: "fast-forward", to: now + 60000n });
  return {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "quest",
    pack,
    steps: steps.length <= SCENARIO_LIMITS.steps ? steps : batchCommands(steps),
    assertions: [
      ...(wakes.length === 0
        ? []
        : [
            {
              id: "quest-wakes-complete",
              kind: "path",
              run: "main",
              path: ["answers"],
              operator: "eq",
              value: wakes,
            },
          ]),
      {
        id: "cue-visits-complete",
        kind: "eventCount",
        run: "main",
        eventType: "movement.completed",
        operator: "eq",
        value: moves,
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

/** Keep root plans bounded without changing any native command or cue ordering. */
function batchCommands(steps: unknown[]) {
  const result: unknown[] = [];
  let commands: unknown[] = [];
  const flush = () => {
    if (commands.length === 0) return;
    result.push({ kind: "batch", key: `movement-batch-${result.length + 1}`, commands });
    commands = [];
  };
  for (const step of steps) {
    if ((step as { kind: string }).kind === "command") {
      commands.push(step);
      if (commands.length === SCENARIO_LIMITS.steps) flush();
    } else {
      flush();
      result.push(step);
    }
  }
  flush();
  return result;
}
