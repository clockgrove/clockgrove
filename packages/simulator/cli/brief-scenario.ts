import { authoredSources } from "@clockgrove/contracts";
import { fixedPoint, movementCompletionTime } from "@clockgrove/domain";
import { SCENARIO_LIMITS } from "../src/scenario/document.js";
import {
  actorId,
  BRIEF_DECISION_INTERVAL_MS,
  briefTalkLine,
  FRAME,
  landmarkId,
  PLAYER,
} from "./brief-pack.js";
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
      let current = before;
      let segment = 0;
      while (current.some((coordinate, index) => coordinate !== coordinates[index])) {
        const completion = (target: bigint[]) =>
          movementCompletionTime({
            waypoints: [current.map(fixedPoint), target.map(fixedPoint)],
            startTime: now,
            speed: { kind: "constant-units-per-second", unitsPerSecond: fixedPoint(speed) },
          });
        let target = coordinates;
        if (completion(target) - now > BRIEF_DECISION_INTERVAL_MS) {
          // movement.passed-time@2 permits one decision interval per native command. Bounding
          // each axis by its share of the Manhattan distance guarantees that deadline in 2D/3D.
          const maximumAxisStep =
            (speed * BRIEF_DECISION_INTERVAL_MS) / 1000n / BigInt(current.length);
          target = current.map((coordinate, index) => {
            const delta = coordinates[index]! - coordinate;
            return (
              coordinate +
              (delta > maximumAxisStep
                ? maximumAxisStep
                : delta < -maximumAxisStep
                  ? -maximumAxisStep
                  : delta)
            );
          });
        }
        steps.push({
          kind: "command",
          key: segment === 0 ? actor.key : `${actor.key}-segment-${segment + 1}`,
          type: "movement.start",
          version: 1,
          payload: {
            objectId: actor.id,
            destination: {
              kind: "pose",
              pose: { frameId: FRAME, frameVersion: 1, coordinates: target },
            },
            unitsPerSecond: speed,
          },
        });
        // Native commands observe completion serially, including intermediate long-journey legs.
        now = completion(target);
        current = target;
        positions.set(actor.id, target);
        moves++;
        segment++;
      }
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
      const sources = authoredSources(line, id, line);
      steps.push({ kind: "ask", key, actor: id, question: line });
      wakes.push({
        step: key,
        actor: id,
        question: line,
        mode: "cognitive",
        answer: line,
        cited: [],
        withheld: [],
        ...(sources && { sources }),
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
  steps.push({
    kind: "advance",
    key: "settle-cues",
    mode: "fast-forward",
    to: now + BRIEF_DECISION_INTERVAL_MS,
  });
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
        lines: [briefTalkLine(entry.sentence || entry.personality, entry.id)],
      })),
      quest: brief.quest.map((entry, index) => ({
        id: `quest-${index + 1}`,
        when: entry.when,
        wakes: entry.wakes,
        cues: entry.cues,
        lines: entry.wakes.map((sourceId) => ({
          actor: actorId(brief.actors.findIndex((actor) => actor.id === sourceId)),
          text: briefTalkLine(entry.when, sourceId),
        })),
      })),
    },
  };
}

/** Keep root plans bounded without changing any native command or cue ordering. */
function batchCommands(steps: unknown[], omitArrivals = false): unknown[] {
  const result: unknown[] = [];
  let commands: unknown[] = [];
  const flush = () => {
    if (commands.length === 0) return;
    result.push({ kind: "batch", key: `movement-batch-${result.length + 1}`, commands });
    commands = [];
  };
  for (const step of steps) {
    const entry = step as { kind: string; key: string };
    // Native movement commands already finish at arrival; only the final settle advances time.
    if (omitArrivals && entry.kind === "advance" && entry.key.endsWith("-arrive")) continue;
    if (entry.kind === "command") {
      commands.push(step);
      if (commands.length === SCENARIO_LIMITS.steps) flush();
    } else {
      flush();
      result.push(step);
    }
  }
  flush();
  if (result.length <= SCENARIO_LIMITS.steps) return result;
  if (!omitArrivals) return batchCommands(steps, true);
  const compact: unknown[] = [];
  let members: unknown[] = [];
  const flushSequence = () => {
    if (members.length === 0) return;
    compact.push({ kind: "sequence", key: `quest-sequence-${compact.length + 1}`, steps: members });
    members = [];
  };
  for (const step of steps) {
    const entry = step as { kind: string; key: string };
    if (entry.kind === "advance" && entry.key.endsWith("-arrive")) continue;
    if (entry.kind === "command" || entry.kind === "ask") {
      members.push(step);
      if (members.length === SCENARIO_LIMITS.steps) flushSequence();
    } else {
      flushSequence();
      compact.push(step);
    }
  }
  flushSequence();
  if (compact.length <= SCENARIO_LIMITS.steps) return compact;
  const grouped: unknown[] = [];
  for (let index = 0; index < result.length; index += SCENARIO_LIMITS.steps) {
    const members = result.slice(index, index + SCENARIO_LIMITS.steps);
    const last = members.findIndex((step) => (step as { kind: string }).kind === "advance");
    if (last !== -1) {
      const preceding = members.slice(0, last);
      if (preceding.length)
        grouped.push({ kind: "sequence", key: `quest-group-${index + 1}`, steps: preceding });
      grouped.push(...members.slice(last));
    } else {
      grouped.push({ kind: "sequence", key: `quest-group-${index + 1}`, steps: members });
    }
  }
  return grouped;
}
