import { canMergePlayState, canonicalSerialize, ceilingOf } from "../../kernel/src/index.js";
import { type CommandSpec, type Options, optionValue } from "../../simulator/cli/args.js";
import { make } from "../../simulator/cli/commands/make.js";
import { failed, type Outcome, succeed, usage } from "../../simulator/cli/envelope.js";
import type { CheckMadeGame } from "../../simulator/cli/make-world.js";
import { readingOption } from "../../simulator/cli/reading.js";
import { playClocks } from "./play-clocks.js";
import { type Position, person, playWorld, seededPlayWorld } from "./play-world.js";

type Step = { player: number } & (
  | { kind: "move"; exit: string }
  | { kind: "pickup" | "drop"; objectId: string }
);
type Branch = { position: Position; route: Step[]; parents: Set<Branch> };

// Compare untimed worlds by delays, preserving queue order and the age of needs. Each guest has one body, so its last
// placement event is attribution only. Keep inventory, discoveries and scores.
function positionParts({ document, clock }: Position) {
  const { simulationTime, revision, visitors, entities, ...state } = document.state;
  // A solo player always starts the next act at now. With another player,
  // the same move can overlap an earlier act and leave a decision pending.
  const shared = visitors && visitors.length > 1 && clock.shared;
  return {
    state,
    ...(shared && {
      shared: {
        start: shared.start - simulationTime,
        busy: shared.busy
          .map(({ personaId, until }) => ({ personaId, until: until - simulationTime }))
          .sort((a, b) => (a.personaId < b.personaId ? -1 : a.personaId > b.personaId ? 1 : 0)),
      },
    }),
    entities: entities.map(({ needs, ...entity }) =>
      needs
        ? { ...entity, needs: { ...needs, integratedAt: needs.integratedAt - simulationTime } }
        : entity,
    ),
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
    visitors: visitors?.map(({ placedBy, ...body }) => body) ?? [],
    randomState: document.randomState,
  };
}

// Only for explaining a cutoff. Never use this coarser comparison for admission.
function cutoffDetail(queue: Branch[], overflow: Position) {
  const windows = new Set<string>();
  let overlap = false;
  const samples = new Map<string, Map<string, string>>();
  const changed = new Set<string>();
  for (const position of [...queue.map((b) => b.position), overflow]) {
    const { entities, schedules, ...rest } = positionParts(position);
    if (!overlap && rest.visitors.length > 1) {
      const { shared, ...other } = rest;
      const key = canonicalSerialize([other, entities, schedules]);
      // Admission already distinguished every full key, including the overflow.
      overlap = windows.has(key);
      windows.add(key);
    }
    const ids = new Set(schedules.map(({ payload }) => payload.objectId));
    if (!ids.size) continue;
    const key = canonicalSerialize([
      rest,
      entities.filter((e) => !ids.has(e.objectId)),
      [...ids].sort(),
    ]);
    const previous = samples.get(key);
    const current = new Map<string, string>();
    for (const id of ids) {
      const value = canonicalSerialize([
        entities.filter((e) => e.objectId === id),
        schedules.filter(({ payload }) => payload.objectId === id),
      ]);
      if (previous && previous.get(id) !== value) changed.add(id);
      current.set(id, value);
    }
    if (!previous) samples.set(key, current);
  }
  const characters = changed.size
    ? ` Character state or schedule differed for ${[...changed].join(", ")}.`
    : "";
  return characters + (overlap ? " Players’ overlapping acts left different busy intervals." : "");
}

// A full command and world snapshot per branch make the old compact solver's bound impractical.
const DEFAULT_POSITIONS = 1000;

type ToolStep = { player: number; action: Record<string, unknown>; seated?: number };
type PlaySteps = (
  pack: string,
  acts: ToolStep[],
  route: { game: string; players: number; start: boolean },
) => Promise<{
  failure?: { index: number; kind: string; difference: string } | undefined;
  ending?: { ending: string; players: { result: string }[] };
}>;
function steps(text: string): Step[] | { acts: ToolStep[] } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (!Array.isArray(value)) return;
  const result: Step[] = [];
  const acts: ToolStep[] = [];
  for (const step of value) {
    if (
      !step ||
      typeof step !== "object" ||
      Array.isArray(step) ||
      !Number.isSafeInteger(step.player) ||
      step.player < 1
    )
      return;
    const { player, ...action } = step;
    if (step.action) {
      if (
        typeof step.action.kind !== "string" ||
        (step.seated !== undefined && (!Number.isSafeInteger(step.seated) || step.seated < player))
      )
        return;
      acts.push(step);
      continue;
    }
    if (typeof step.kind !== "string" || !step.kind) return;
    acts.push({ player, action });
    if (!["move", "pickup", "drop"].includes(step.kind)) continue;
    if (Object.keys(step).length !== 3) return;
    if (step.kind === "move" && typeof step.exit === "string" && step.exit) result.push(step);
    else if (
      (step.kind === "pickup" || step.kind === "drop") &&
      typeof step.objectId === "string" &&
      step.objectId
    )
      result.push(step);
    else return;
  }
  return result.length === acts.length ? result : { acts };
}

function failure(code: string, message: string, result: unknown = null) {
  return failed({ code, path: "game", message }, result);
}

export const checkMadeGame: CheckMadeGame = (source, seed) =>
  check({ "--game": "journey" }, seededPlayWorld(source, seed));
export const makeCommand = make(checkMadeGame);

async function check(
  options: Options,
  made?: ReturnType<typeof seededPlayWorld>,
  playSteps?: PlaySteps,
): Promise<Outcome> {
  const limit = Number(options["--max-positions"] ?? DEFAULT_POSITIONS);
  if (!Number.isSafeInteger(limit) || limit < 1 || !/^\d+$/.test(options["--max-positions"] ?? "1"))
    return usage("MALFORMED_VALUE", "--max-positions", "expected a positive integer");
  const replay = options["--steps"] === undefined ? undefined : steps(options["--steps"]);
  if (options["--steps"] !== undefined && !replay)
    return usage("MALFORMED_VALUE", "--steps", "expected a JSON array of walkthrough steps");
  const world = made ?? (await playWorld(optionValue(options, "--pack")));
  if (!world.ok) return failed(world.error);
  const { policy, act } = world;
  const usesSolver = !replay || Array.isArray(replay);
  const turnGame = policy.games?.find(({ turns }) => turns);
  if (usesSolver && turnGame)
    return failure("INCOMPLETE", `Turns were not enforced for game ${turnGame.id}.`, {
      complete: false,
      stopped: "unsupported-turns",
    });
  const game =
    replay && !options["--game"] && policy.games?.length === 1
      ? policy.games[0]
      : policy.games?.find(({ id }) => id === options["--game"]);
  if (!game || (usesSolver && (game.start.on === "event" || game.players.roles)))
    return failure(
      "UNSUPPORTED_GAME",
      "Select a world- or player-start game open to ordinary players.",
    );
  const players = Math.min(game.players.max, policy.maximumPlayers ?? game.players.max);
  if (players < game.players.min)
    return failure("TOO_FEW_PLAYERS", "The world cannot seat enough players.");
  const goals = game.endings
    .filter((e) => e.result === "win" || e.others === "win")
    .map((e) => e.id);
  if (!goals.length) return failure("NO_GOAL", "The game declares no winning ending.");
  if (!usesSolver) {
    if (!playSteps) throw new Error("Walkthrough requires the guest tools");
    const { acts } = replay;
    const index = acts.findIndex((step) => step.player > players || (step.seated ?? 0) > players);
    if (index >= 0) return failure("INVALID_STEP", "Player absent.", { index });
    const { failure: problem, ending } = await playSteps(optionValue(options, "--pack"), acts, {
      game: game.id,
      players: acts.at(-1)?.seated ?? players,
      start: game.start.on === "players",
    });
    if (problem)
      return failure(
        "STEP_FAILED",
        `Step ${problem.index} (${problem.kind}): ${problem.difference}`,
        { index: problem.index - 1 },
      );
    const result = { ending: ending?.ending ?? null, steps: acts.length };
    return ending?.players.some((p) => p.result === "win")
      ? succeed(result)
      : failure("NOT_WON", "The walkthrough did not win.", result);
  }
  let initial = world.initial;
  const ending = (p: Position) => p.document.state.games?.ended.find((e) => e.game === game.id);
  let seated = 0;
  async function enter(player: number, action?: object) {
    const joined = action
      ? await act(initial, player, "visitor.commons", { action })
      : await act(initial, player, "visitor.join", {});
    if (!joined.position)
      return failure("JOIN_FAILED", joined.refusal ?? joined.stopped, { complete: false, player });
    initial = joined.position;
    return undefined;
  }
  for (let player = 1; player <= players; player++) {
    const failed = await enter(player);
    if (failed) return failed;
    if (game.start.on === "world") seated++;
    if (ending(initial)) break;
  }
  if (game.start.on === "players") {
    const failed = await enter(1, { kind: "game-start", game: game.id });
    if (failed) return failed;
    seated = 1;
    for (let player = 2; player <= players && !ending(initial); player++) {
      const gameId = initial.document.state.games?.open.find(
        (open) => open.game === game.id,
      )?.gameId;
      if (!gameId) return failure("JOIN_FAILED", "The game did not open.");
      const refused =
        (await enter(1, { kind: "game-invite", gameId, personaId: person(player).personaId })) ??
        (await enter(player, { kind: "game-join", gameId }));
      if (refused) return refused;
      seated++;
    }
  }
  const elapsed = (p: Position) =>
    (p.document.state.simulationTime - world.initial.document.state.simulationTime).toString();
  const play = (position: Position, step: Step) => {
    const { player, ...action } = step;
    return action.kind === "move"
      ? act(position, player, "visitor.move", { exit: action.exit })
      : act(position, player, "visitor.mobility", { action });
  };
  const won = (p: Position) =>
    ending(p)?.players.some((player) => player.result === "win") ?? false;
  if (replay) {
    let position = initial;
    for (const [index, step] of replay.entries()) {
      if (ending(position) || step.player > seated)
        return failure("INVALID_STEP", "Game ended or player absent.", { index });
      const next = await play(position, step);
      if (!next.position) return failure("STEP_FAILED", next.refusal ?? next.stopped, { index });
      position = next.position;
    }
    const result = {
      ending: ending(position)?.ending ?? null,
      elapsedMs: elapsed(position),
      steps: replay.length,
    };
    return won(position)
      ? succeed(result)
      : failure("NOT_WON", "The walkthrough did not win.", result);
  }
  const clocks = playClocks(policy, world.behavior);
  const movable = new Set(
    initial.document.state.entities
      .filter((e) => ceilingOf(policy, e.archetypeId) !== "anchored")
      .map((e) => String(e.objectId)),
  );
  const objects = policy.entities.filter((item) => movable.has(item.id)).map((item) => item.id);
  function* candidates(position: Position): Generator<Step> {
    for (let player = 1; player <= seated; player++) {
      const space = position.document.state.visitors?.find(
        (v) => v.personaId === person(player).personaId,
      )?.spaceId;
      for (const exit of policy.spaces.find((s) => s.id === space)?.exits ?? [])
        yield { player, kind: "move", exit: exit.name };
      for (const objectId of objects)
        for (const kind of ["pickup", "drop"] as const) yield { player, kind, objectId };
    }
  }
  const queue: Branch[] = [];
  const seen = new Map<string, Branch>();
  const winning = new Set<Branch>();
  function admit(position: Position, parent?: Branch, step?: Step) {
    for (const schedule of position.document.schedules)
      if (schedule.kind !== "world.decision") clocks.add(schedule.kind);
    const key = canMergePlayState(position.document.state, clocks)
      ? canonicalSerialize(positionParts(position))
      : undefined;
    let branch = key === undefined ? undefined : seen.get(key);
    if (!branch) {
      if (queue.length >= limit) return false;
      branch = {
        position,
        route: parent && step ? [...parent.route, step] : [],
        parents: new Set(),
      };
      queue.push(branch);
      if (key !== undefined) seen.set(key, branch);
    }
    if (parent) branch.parents.add(parent);
    return true;
  }
  admit(initial);
  const reached = new Set<string>();
  let walkthrough: Step[] | undefined;
  let loss: Step[] | undefined;
  let lostEnding: string | undefined;
  let stopped: string | undefined;
  let detail = "";
  let attempts = 0;
  let winTime: string | undefined;
  search: for (const branch of queue) {
    const { position, route } = branch;
    const end = ending(position);
    if (end) {
      if (won(position)) {
        winning.add(branch);
        reached.add(end.ending);
        walkthrough ??= route;
        winTime ??= elapsed(position);
      } else if (!loss) {
        loss = route;
        lostEnding = end.ending;
      }
      continue;
    }
    // A cutoff leaves admitted siblings in the queue. Keep their terminal evidence.
    if (stopped) continue;
    let advanced = false;
    for (const step of candidates(position)) {
      attempts++;
      const next = await play(position, step);
      if (next.stopped) {
        stopped = next.stopped;
        continue search;
      }
      if (!next.position) continue;
      if (!admit(next.position, branch, step)) {
        stopped = "max-positions";
        if (!clocks.size) detail = cutoffDetail(queue, next.position);
        continue search;
      }
      advanced = true;
    }
    if (!advanced) loss ??= route;
  }
  if (!stopped && winning.size) {
    // Set iteration visits newly added predecessors until no more can reach a win.
    for (const branch of winning) for (const parent of branch.parents) winning.add(parent);
    const trapped = queue.find((branch) => !winning.has(branch));
    loss = trapped?.route;
    lostEnding = trapped && ending(trapped.position)?.ending;
  }
  const result = {
    scope: { game: game.id, players: seated, acts: ["move", "pickup", "drop"], objects },
    positions: queue.length,
    attempts,
    complete: !stopped,
    stopped: stopped ?? null,
    reached: [...reached],
    walkthrough: walkthrough ?? null,
    elapsedMs: winTime ?? null,
    loss: loss ?? null,
    lostEnding: lostEnding ?? null,
    ...(!stopped && { unreachable: goals.filter((goal) => !reached.has(goal)) }),
  };
  if (stopped) {
    if (clocks.size) detail = ` Clock-dependent play: ${[...clocks].join(", ")}.`;
    return failure(
      "INCOMPLETE",
      `Search stopped before exhausting the listed acts.${detail}`,
      result,
    );
  }
  if (loss || reached.size < goals.length)
    return failure(
      loss ? "TRAP" : "UNREACHABLE",
      "A branch cannot win or a winning ending was never reached with the listed acts.",
      result,
    );
  return succeed(result);
}

export function livingCommands(commands: Map<string, CommandSpec>, playSteps: PlaySteps) {
  commands.set("pack make", makeCommand);
  const legacy = commands.get("pack winnability")!;
  const run = (options: Options) =>
    readingOption("--pack", () => check(options, undefined, playSteps));
  commands.set("pack winnability", {
    ...legacy,
    optional: [...(legacy.optional ?? []), "--game", "--steps"],
    run: (options) =>
      options["--game"] || options["--steps"] !== undefined ? run(options) : legacy.run(options),
  });
  commands.set("pack walkthrough", { options: ["--pack", "--game", "--steps"], run });
  return commands;
}
