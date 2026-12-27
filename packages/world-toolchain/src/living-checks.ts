import { ceilingOf } from "../../kernel/src/index.js";
import { type CommandSpec, type Options, optionValue } from "../../simulator/cli/args.js";
import { make } from "../../simulator/cli/commands/make.js";
import { failed, type Outcome, succeed, usage } from "../../simulator/cli/envelope.js";
import { fromText } from "../../simulator/cli/from-text.js";
import type { CheckMadeGame } from "../../simulator/cli/make-world.js";
import { readingOption } from "../../simulator/cli/reading.js";
import { actionScope, choices, command, type Step, steps, type ToolStep } from "./play-actions.js";
import { playClocks } from "./play-clocks.js";
import { playOutcomes } from "./play-outcomes.js";
import { playPositions } from "./play-positions.js";
import { playReport } from "./play-report.js";
import { type Position, person, playWorld, seededPlayWorld } from "./play-world.js";

// Preserve the CLI budget. The pending breadth-first layer still holds complete worlds.
const DEFAULT_POSITIONS = 1000;

type PlaySteps = (
  pack: string,
  acts: ToolStep[],
  route: { game: string; players: number; start: boolean },
) => Promise<{
  failure?: { index: number; kind: string; difference: string } | undefined;
  ending?: { ending: string; players: { result: string }[] };
}>;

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
  const { policy } = world;
  const game =
    replay && !options["--game"] && policy.games?.length === 1
      ? policy.games[0]
      : policy.games?.find(({ id }) => id === options["--game"]);
  if (!game) return failure("UNSUPPORTED_GAME", "Select a declared game.");
  const role = game.players.roles?.[0];
  const act = (before: Position, player: number, type: string, payload: object) =>
    world.act(before, player, type, payload, role);
  const players = Math.min(game.players.max, policy.maximumPlayers ?? game.players.max);
  if (players < game.players.min)
    return failure("TOO_FEW_PLAYERS", "The world cannot seat enough players.");
  const goals = game.endings
    .filter((e) => e.result === "win" || e.others === "win")
    .map((e) => e.id);
  if (!goals.length) return failure("NO_GOAL", "The game declares no winning ending.");
  if (replay && !Array.isArray(replay)) {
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
  for (const other of policy.games ?? []) {
    const unsupported = other.turns?.phases.find(
      (p) => p.rule === "sealed" || ("deadlineMs" in p && p.deadlineMs !== undefined),
    );
    const reason = unsupported
      ? `phase ${unsupported.id} needs ${unsupported.rule === "sealed" ? "secret orders" : "a wall deadline"}`
      : other.turns?.characters?.length
        ? "resident seats"
        : other.starts
          ? "assigned starts"
          : other.sides
            ? "sides"
            : other.atOnce > 1
              ? "concurrent games"
              : undefined;
    if (reason)
      return failure("INCOMPLETE", `Cannot settle ${other.id}: ${reason}.`, {
        complete: false,
        stopped: reason,
      });
  }
  let initial = world.initial;
  const ending = (p: Position) => p.document.state.games?.ended.find((e) => e.game === game.id);
  function awards(p: Position) {
    const instance =
      ending(p) ?? p.document.state.games?.open.find((open) => open.game === game?.id);
    return [...new Set(p.awards.filter((a) => a.gameId === instance?.gameId).map((a) => a.points))];
  }
  const initialAwards = new Set<string>();
  // A route that uses an optional player without an arrival starts fully seated.
  const implicitSeats =
    replay?.some((s) => s.player > game.players.min) && !replay.some((s) => s.kind === "join");
  const seated = implicitSeats ? players : game.players.min;
  async function enter(player: number, action?: object) {
    const joined = action
      ? await act(initial, player, "visitor.commons", { action })
      : await act(initial, player, "visitor.join", {});
    if (!joined.position)
      return failure("JOIN_FAILED", joined.refusal ?? joined.stopped, { complete: false, player });
    initial = joined.position;
    for (const point of awards(initial)) initialAwards.add(point);
    return undefined;
  }
  for (let player = 1; player <= seated; player++) {
    const failed = await enter(player);
    if (failed) return failed;
    if (ending(initial)) break;
  }
  if (game.start.on === "players") {
    const failed = await enter(1, { kind: "game-start", game: game.id });
    if (failed) return failed;

    for (let player = 2; player <= seated && !ending(initial); player++) {
      const gameId = initial.document.state.games?.open.find(
        (open) => open.game === game.id,
      )?.gameId;
      if (!gameId) return failure("JOIN_FAILED", "The game did not open.");
      const refused =
        (await enter(1, { kind: "game-invite", gameId, personaId: person(player).personaId })) ??
        (await enter(player, { kind: "game-join", gameId }));
      if (refused) return refused;
    }
  }
  const elapsed = (p: Position) =>
    (p.document.state.simulationTime - world.initial.document.state.simulationTime).toString();
  const play = async (position: Position, step: Step) => {
    const gameId = position.document.state.games?.open.find((g) => g.game === game.id)?.gameId;
    const cmd = command(
      step,
      gameId,
      step.kind === "offer" ? ((await world.menu(position, step.player, role)) ?? []) : [],
    );
    if (!cmd) return { refusal: "Act not offered here." } as const;
    const { type, payload } = cmd;
    return act(position, step.player, type, payload);
  };
  const won = (p: Position) =>
    ending(p)?.players.some((player) => player.result === "win") ?? false;
  if (replay) {
    let position = initial;
    for (const [index, step] of replay.entries()) {
      if (
        ending(position) ||
        step.player > players ||
        (step.kind === "game-invite" && step.guest > players)
      )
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
  const scope = actionScope(policy, game, players, objects);
  const outcomes = playOutcomes();
  const acts = new Set(["move", "pickup", "drop"]);
  const positions = playPositions(clocks);
  const report = playReport(game.score?.points.map((point) => point.id) ?? [], goals, [
    ...initialAwards,
  ]);
  const { visits } = report;
  const pending = new Map<number, Position>();
  let started = false;
  function admit(position: Position) {
    const index = visits.length;
    const known = positions.find(position, index);
    if (known !== undefined) return known;
    if (index >= limit) return;
    const end = ending(position);
    const open = position.document.state.games?.open.find((g) => g.game === game?.id);
    started ||= !!open || !!end;
    visits.push({
      awarded: open?.players.flatMap((player) => player.awarded) ?? [],
      elapsedMs: elapsed(position),
      won: won(position),
      ...(end && { ending: end.ending }),
      incoming: [],
    });
    if (!end) pending.set(index, position);
    return index;
  }
  admit(initial);
  let stopped: string | undefined;
  let attempts = 0;
  // Map iteration picks up newly admitted worlds in breadth-first order.
  search: for (const [from, position] of pending) {
    pending.delete(from);
    let advanced = false;
    for await (const group of choices(
      position,
      policy,
      game,
      players,
      objects,
      scope,
      limit,
      (player) => world.menu(position, player, role),
    )) {
      if (typeof group === "string") {
        stopped = group;
        break search;
      }
      const successors: number[] = [];
      for (const step of group) {
        acts.add("result" in step ? "try" : step.kind === "offer" ? step.act.kind : step.kind);
        attempts++;
        const next = await play(position, step);
        if (next.stopped) {
          stopped = next.stopped;
          break search;
        }
        if (!next.position) {
          if (step.kind === "move" && !step.result)
            report.blocked.push({ from, step, reason: next.refusal });
          continue;
        }
        const to = admit(next.position);
        if (to === undefined) {
          stopped = "max-positions";
          break search;
        }
        const spaceId =
          position.document.state.visitors?.find(
            (v) => v.personaId === person(step.player).personaId,
          )?.spaceId ?? null;
        report.connect({
          from,
          to,
          step,
          spaceId,
          durationMs: (
            next.position.document.state.simulationTime - position.document.state.simulationTime
          ).toString(),
          awards: awards(next.position),
        });
        successors.push(to);
        advanced = true;
      }
      if (successors.length && successors.length !== group.length) {
        stopped = "unsettled-skill";
        break search;
      }
      outcomes.choice(from, successors);
    }
    if (!advanced) visits[from]!.deadEnd = true;
  }
  if (!stopped && game.start.on === "event" && !started)
    stopped = `event not observed: ${game.start.type}`;
  const result = {
    scope: { game: game.id, players, seated, ...(role && { role }), acts: [...acts], objects },
    forcedWin: outcomes.forced(visits, !stopped),
    positions: visits.length,
    attempts,
    complete: !stopped,
    stopped: stopped ?? null,
    ...report.finish(!stopped),
  };
  if (stopped) {
    const detail = clocks.size
      ? ` Clock-dependent play: ${[...clocks].join(", ")}.`
      : positions.detail();
    return failure(
      "INCOMPLETE",
      `Search stopped before exhausting the listed acts.${detail}`,
      result,
    );
  }
  if (result.loss || result.reached.length < goals.length)
    return failure(
      result.loss ? "TRAP" : "UNREACHABLE",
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
  commands.set("pack from-text", fromText(run));
  commands.set("pack winnability", {
    ...legacy,
    optional: [...(legacy.optional ?? []), "--game", "--steps"],
    run: (options) =>
      options["--game"] || options["--steps"] !== undefined ? run(options) : legacy.run(options),
  });
  commands.set("pack walkthrough", { options: ["--pack", "--game", "--steps"], run });
  return commands;
}
