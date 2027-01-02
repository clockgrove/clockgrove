import { createHash } from "node:crypto";
import {
  canMergePlayState,
  canonicalSerialize,
  remembersVisitorExit,
} from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Position } from "./play-world.js";

// Compare untimed worlds by delays, preserving queue order and the age of needs. Each guest has one body, so its last
// placement event is attribution only. Keep inventory, discoveries and scores.
function positionParts(
  policy: VisitorPolicy,
  { document, clock, words, accounts, seating }: Position,
  world: Position["document"]["state"],
) {
  const { simulationTime, revision, visitors, gifts, lifts, entities, elements, ...state } = world;
  // A solo player always starts the next act at now. With another player,
  // the same move can overlap an earlier act and leave a decision pending.
  const shared = visitors && visitors.length > 1 && clock.shared;
  return {
    seating,
    state,
    accounts: accounts ?? {},
    skip:
      clock.skip?.map(({ personaId, allowed, until }) => ({
        personaId,
        allowed,
        remaining: until === undefined ? null : until - simulationTime,
      })) ?? [],
    words: words ?? {},
    fastenings: document.state.fastenings ?? null,
    ...(shared && {
      shared: {
        start: shared.start - simulationTime,
        busy: shared.busy
          .map(({ personaId, until }) => ({ personaId, until: until - simulationTime }))
          .sort((a, b) => (a.personaId < b.personaId ? -1 : a.personaId > b.personaId ? 1 : 0)),
      },
    }),
    ...(elements && {
      elements: { ...elements, integratedAt: elements.integratedAt - simulationTime },
    }),
    entities: entities.map(({ actor: needs, ownership, ...entity }) => ({
      ...entity,
      ...(needs && { actor: { ...needs, integratedAt: needs.integratedAt - simulationTime } }),
      // Title dates are attribution. Claim deadlines live in separate, clock-sensitive state.
      ...(ownership && { ownership: { ...ownership, since: 0n } }),
    })),
    schedules: document.schedules.map(
      ({ dueAt, kind, priority, tieBreakKey, payloadVersion, payload, catchUpClass }) => ({
        remaining: dueAt - simulationTime,
        kind,
        priority,
        tieBreakKey,
        payloadVersion,
        payload,
        catchUpClass,
      }),
    ),
    // Walkthrough replies select a person. Their menu resolves the current offer id.
    // A lift invitation's revision only selects the request on the current
    // menu. Keep the people and the request, as for gift ids.
    lifts:
      lifts?.map(({ invitations, ...lift }) => ({
        ...lift,
        invitations: invitations?.map(({ revision, ...invitation }) => invitation) ?? [],
      })) ?? [],
    gifts: gifts?.map(({ id, ...gift }) => gift) ?? [],
    // Feeling an ordinary thing only names it: the search acts by its id either way.
    // The search issues moves by exit id. Neither remembered labels nor the move count affect them.
    visitors:
      visitors?.map(({ placedBy, moves, places, discoveries, felt, crossings, ...body }) => {
        const observer = {
          personaId: body.personaId,
          senses: {
            burning: [],
            discoveries: [],
            crossings: crossings.map((c) => ({
              ...c,
              kind: "moved" as const,
              personaId: body.personaId,
            })),
          },
        };
        // Only unlit exits in dark places consult the history, in either paired direction.
        return {
          ...body,
          discoveries: [...discoveries].sort(),
          crossings: policy.spaces.flatMap((room) =>
            room.dark
              ? room.exits.flatMap((exit) =>
                  !exit.lit && remembersVisitorExit(policy, observer, room, exit)
                    ? [[room.id, exit.name]]
                    : [],
                )
              : [],
          ),
        };
      }) ?? [],
    randomState: document.randomState,
  };
}

function digest(value: unknown) {
  return createHash("sha256").update(canonicalSerialize(value)).digest("base64");
}

/** Keep comparison keys and cutoff diagnostics without retaining expanded worlds. */
export function playPositions(clocks: Set<string>, policy: VisitorPolicy) {
  const seen = new Map<string, number>();
  const windows = new Set<string>();
  let overlap = false;
  const samples = new Map<string, Map<string, string>>();
  const changed = new Set<string>();
  // Coarser comparisons only explain a cutoff. They never decide admission.
  function observe({ entities, schedules, ...rest }: ReturnType<typeof positionParts>) {
    if (!overlap && rest.visitors.length > 1) {
      const { shared, ...other } = rest;
      const key = digest([other, entities, schedules]);
      // Admission already distinguished every full key, including the overflow.
      overlap = windows.has(key);
      windows.add(key);
    }
    const ids = new Set(schedules.map(({ payload }) => payload.objectId));
    if (!ids.size) return;
    const key = digest([rest, entities.filter((e) => !ids.has(e.objectId)), [...ids].sort()]);
    const previous = samples.get(key);
    const current = new Map<string, string>();
    for (const id of ids) {
      const value = digest([
        entities.filter((e) => e.objectId === id),
        schedules.filter(({ payload }) => payload.objectId === id),
      ]);
      if (previous && previous.get(id) !== value) changed.add(id);
      current.set(id, value);
    }
    if (!previous) samples.set(key, current);
  }
  function detail() {
    const characters = changed.size
      ? ` Character state or schedule differed for ${[...changed].join(", ")}.`
      : "";
    return (
      characters + (overlap ? " Players’ overlapping acts left different busy intervals." : "")
    );
  }

  function find(position: Position, index: number) {
    for (const schedule of position.document.schedules)
      if (schedule.kind !== "world.decision") clocks.add(schedule.kind);
    // With no pending decisions, prints change what a guest sees but cannot
    // affect the audited acts or goals. Keep them in the world used for play.
    const { state, schedules } = position.document;
    // Latches and braces have no clock. Compare their full state separately.
    const { fastenings, ...base } = state;
    let compared = base;
    if (state.footprints && !schedules.length) {
      const { footprints, ...rest } = base;
      compared = rest;
    }
    const { lifts, ...rest } = compared;
    if (!canMergePlayState(rest, clocks)) return;
    const parts = positionParts(policy, position, compared);
    const key = digest(parts);
    const found = seen.get(key);
    if (found !== undefined) return found;
    observe(parts);
    seen.set(key, index);
    return undefined;
  }
  return { find, detail };
}
