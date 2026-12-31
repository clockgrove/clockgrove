import { isDeepStrictEqual } from "node:util";
import { AGREED, GAVE_UP, GUEST_PLAYER_ROLES } from "../../domain/src/index.js";
import { ceilingOf } from "../../kernel/src/index.js";
import { availableStarts } from "../../kernel/src/visitor/game-starts.js";
import { placeVocabulary } from "../../kernel/src/visitor/visible-place.js";
import {
  residentActivities,
  thingVocabulary,
  visitorVocabulary,
} from "../../kernel/src/visitor/visible-things.js";
import { type CommandSpec, type Options, optionValue } from "../../simulator/cli/args.js";
import { make } from "../../simulator/cli/commands/make.js";
import { failed, type Outcome, succeed, usage } from "../../simulator/cli/envelope.js";
import { fromText } from "../../simulator/cli/from-text.js";
import type { CheckMadeGame } from "../../simulator/cli/make-world.js";
import { readingOption } from "../../simulator/cli/reading.js";
import { lookCoverage } from "./look-coverage.js";
import { accountAction } from "./play-account.js";
import { actionScope, choices, command, type Step, steps, type ToolStep } from "./play-actions.js";
import { PlayBranches } from "./play-branches.js";
import { playClocks } from "./play-clocks.js";
import { retrieval } from "./play-goals.js";
import { hintExport, ordinaryRoute } from "./play-hints.js";
import { playOutcomes } from "./play-outcomes.js";
import { playPositions } from "./play-positions.js";
import { playerState, playReport } from "./play-report.js";
import { seating } from "./play-starters.js";
import { type Position, person, playWorld, seededPlayWorld } from "./play-world.js";
import { visitorPack } from "./visitor-pack.js";
import { changed, followed, readWin, saveWin, type Win, winName } from "./wins.js";

// Preserve the CLI budget. The pending breadth-first layer still holds complete worlds.
export const WINNABILITY_POSITION_LIMIT = 1000;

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
  worstCase = false,
  comparison?: (routes: ReturnType<ReturnType<typeof playReport>["finish"]>["routes"]) => void,
  saved?: { expected?: Win["steps"]; steps: Win["steps"] },
): Promise<Outcome> {
  const shortest = options["--search"] === "shortest";
  const witness = options["--search"] === "win";
  if (
    options["--search"] !== undefined &&
    ((!shortest && !witness) || !options["--game"] || options["--steps"] !== undefined)
  )
    return usage(
      "MALFORMED_VALUE",
      "--search",
      "use win or shortest with --game and without --steps",
    );
  const limit = Number(options["--max-positions"] ?? WINNABILITY_POSITION_LIMIT);
  if (!Number.isSafeInteger(limit) || limit < 1 || !/^\d+$/.test(options["--max-positions"] ?? "1"))
    return usage("MALFORMED_VALUE", "--max-positions", "expected a positive integer");
  let replay = options["--steps"] === undefined ? undefined : steps(options["--steps"]);
  if (options["--steps"] !== undefined && !replay)
    return usage("MALFORMED_VALUE", "--steps", "expected a JSON array of walkthrough steps");
  if (options["--hints"] !== undefined) {
    if (
      options["--hints"] !== "fair" ||
      !Array.isArray(replay) ||
      replay.some((step, i) => i > 0 && step.kind === "setup")
    )
      return usage("MALFORMED_VALUE", "--hints", "use fair with flat search steps");
    replay = ordinaryRoute(replay);
  }
  const world = made ?? (await playWorld(optionValue(options, "--pack")));
  if (!world.ok) return failed(world.error);
  const { policy, hasWords, menu } = world;
  const game =
    options["--game"] === undefined && policy.games?.length === 1
      ? policy.games[0]
      : policy.games?.find(({ id }) => id === options["--game"]);
  if (!game) return failure("UNSUPPORTED_GAME", "Select a declared game.");
  const hints = options["--hints"] === "fair" ? hintExport(game.id) : undefined;
  const guests = game.players.guests !== false;
  const eligible = game.players.roles;
  const role = eligible?.find((candidate) => !guests || GUEST_PLAYER_ROLES.includes(candidate));
  const roles = guests ? GUEST_PLAYER_ROLES : [...new Set(["world-member", role!])];
  const audience = { guests, roles, ...(eligible && { eligible }) };
  const replayAudience = eligible ? audience : {};
  const residents = game.turns?.characters ?? [];
  const minimum = Math.max(1, game.players.min - residents.length);
  const players = Math.min(
    game.players.max - residents.length,
    policy.maximumPlayers ?? game.players.max,
  );
  if (players < minimum) return failure("TOO_FEW_PLAYERS", "The world cannot seat enough players.");
  const goals = game.endings
    .filter((e) => e.result === "win" || e.others === "win")
    .map((e) => e.id);
  if (game.givingUp.result === "win" || game.givingUp.others === "win") goals.push(GAVE_UP);
  if (game.agreeing.result === "win" || game.agreeing.others === "win") goals.push(AGREED);
  if (!goals.length) return failure("NO_GOAL", "The game declares no winning ending.");
  if (replay && !Array.isArray(replay)) {
    if (saved)
      return usage(
        "MALFORMED_VALUE",
        "--steps",
        "save the flat steps of a search or a script; keep played guest tools with `world playtest save`",
      );
    if (!guests)
      return failure(
        "NOT_FOR_GUESTS",
        `${game.id} requires signed-in players with one of: ${eligible!.join(", ")}.`,
        audience,
      );
    if (!playSteps) throw new Error("Walkthrough requires the guest tools");
    const { acts } = replay;
    const index = acts.findIndex(
      (step) => step.player > players || (step.afterJoin ?? step.seated ?? 0) > players,
    );
    if (index >= 0) return failure("INVALID_STEP", "Player absent.", { index });
    const { failure: problem, ending } = await playSteps(optionValue(options, "--pack"), acts, {
      game: game.id,
      players: acts.at(-1)?.afterJoin ?? acts.at(-1)?.seated ?? players,
      start: game.start.on === "players",
    });
    if (problem)
      return failure(
        "STEP_FAILED",
        `Step ${problem.index} (${problem.kind}): ${problem.difference}`,
        { index: problem.index - 1 },
      );
    const result = { ...replayAudience, ending: ending?.ending ?? null, steps: acts.length };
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
      : other.starts?.allocation.by === "choice" && (other !== game || !policy.bodies)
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
    replay?.some((s) => s.player > minimum) && !replay.some((s) => s.kind === "join");
  const seated = implicitSeats ? players : minimum;
  const setup = replay?.[0]?.kind === "setup" ? replay[0] : undefined;
  let opening = new PlayBranches(setup?.outcomes ?? world.trial?.outcomes);
  const party: { start: string; body: string }[] = [];
  function chooseStart() {
    if (game?.starts?.allocation.by !== "choice") return {};
    const open = initial.document.state.games?.open.find((g) => g.game === game.id);
    if (open?.since !== undefined) return {};
    const pool = availableStarts(game, open);
    return { startId: pool[opening.pick("start", pool.length)]!.id };
  }
  const act = (
    before: Position,
    player: number,
    type: string,
    payload: object,
    branches: PlayBranches,
  ) => world.act(before, player, type, payload, roles, branches);
  async function enter(player: number, action?: object) {
    const joined = action
      ? await act(initial, player, "visitor.commons", { action }, opening)
      : await act(initial, player, "visitor.join", {}, opening);
    if (!joined.position)
      return failure("JOIN_FAILED", joined.refusal ?? joined.stopped, { complete: false, player });
    initial = joined.position;
    if (initial.start && policy.bodies)
      party.push({
        start: initial.start.id,
        body: initial.start.body ?? policy.bodies[0]!.id,
      });
    for (const point of awards(initial)) initialAwards.add(point);
    return undefined;
  }
  const seat = async () => {
    initial = { ...world.initial, seating: seating(policy, players, game.players, opening) };
    initialAwards.clear();
    party.length = 0;
    for (let player = 1; player <= seated; player++) {
      const failed = await enter(player);
      if (failed) return failed;
      if (ending(initial)) break;
    }
    if (game.start.on === "players") {
      const failed = await enter(1, { kind: "game-start", game: game.id, ...chooseStart() });
      if (failed) return failed;

      for (let player = 2; player <= seated && !ending(initial); player++) {
        const gameId = initial.document.state.games?.open.find(
          (open) => open.game === game.id,
        )?.gameId;
        if (!gameId) return failure("JOIN_FAILED", "The game did not open.");
        const refused =
          (await enter(1, {
            kind: "game-invite",
            gameId,
            personaId: person(player, initial).personaId,
          })) ?? (await enter(player, { kind: "game-join", gameId, ...chooseStart() }));
        if (refused) return refused;
      }
    }
    return undefined;
  };
  const failedSetup = await seat();
  if (failedSetup) return failedSetup;
  if ((setup || world.trial) && ((setup && setup.player !== 1) || !opening.valid()))
    return failure("INVALID_STEP", "Invalid setup outcomes.", { index: 0 });
  const elapsed = (p: Position) =>
    (p.document.state.simulationTime - world.initial.document.state.simulationTime).toString();
  // Learn from each seat's own view before computing its comparison key or replaying a step.
  async function observeWords(position: Position) {
    if (hasWords)
      for (let player = 1; player <= players; player++) {
        if (
          position.document.state.visitors?.some(
            (v) => v.personaId === person(player, position).personaId && v.spaceId,
          )
        )
          await menu(position, player, roles);
      }
  }
  const play = async (position: Position, step: Step, branches: PlayBranches) => {
    const gameId = position.document.state.games?.open.find((g) => g.game === game.id)?.gameId;
    if (
      step.kind === "game-account" &&
      !isDeepStrictEqual(accountAction(position, step.player, game)?.answers, step.answers)
    )
      return { refusal: "Account unsupported by the playing members’ notebooks." } as const;
    const cmd = command(
      position,
      step,
      gameId,
      step.kind === "offer"
        ? ((await world.menu(position, step.player, roles, step.act.kind === "shove")) ?? [])
        : [],
    );
    if (!cmd) return { refusal: "Act not offered here." } as const;
    const { type, payload } = cmd;
    hints?.record(position, step.player, type, payload);
    return act(position, step.player, type, payload, branches);
  };
  const won = (p: Position) =>
    ending(p)?.players.some(
      (player) =>
        player.result === "win" &&
        player.principalId !== "game-character" &&
        (players === 1 ||
          p.document.state.visitors?.some(
            (v) => v.personaId === player.personaId && v.spaceId !== null,
          )),
    ) ?? false;
  if (replay) {
    let position = initial;
    for (const [index, step] of replay.entries()) {
      if (step === setup) {
        saved?.steps.push({ act: step, followed: followed(position, step.player, [], undefined) });
        continue;
      }
      const spaceId = playerState(position)[step.player - 1]?.spaceId ?? null;
      const at = { index, step: index + 1, act: step, spaceId };
      const named = `Step ${index + 1} (${step.kind} by player ${step.player}${spaceId ? ` in ${spaceId}` : ""})`;
      if (
        ending(position) ||
        step.player > players ||
        (step.kind === "game-invite" && step.guest > players)
      )
        return failure("INVALID_STEP", `${named}: Game ended or player absent.`, at);
      if (hasWords) await observeWords(position);
      const branches = new PlayBranches(step.outcomes);
      const next = await play(position, step, branches);
      if (step.outcomes && !branches.valid())
        return failure("INVALID_STEP", `${named}: Invalid outcomes.`, at);
      const expected = saved?.expected?.[index]?.followed;
      if (!next.position) {
        const actual = next.refusal ?? next.stopped;
        return failure("STEP_FAILED", `${named}: ${actual}`, {
          ...at,
          ...(expected && { expected, actual }),
        });
      }
      position = next.position;
      if (!saved) continue;
      const now = followed(position, step.player, awards(position), ending(position)?.ending);
      const change = expected && changed(expected, now);
      if (change)
        return failure(
          "WIN_CHANGED",
          `${named}: ${change.field} expected ${JSON.stringify(change.expected)}, got ${JSON.stringify(change.actual)}.`,
          { ...at, ...change },
        );
      saved.steps.push({ act: step, followed: now });
    }
    const result = {
      ...replayAudience,
      ending: ending(position)?.ending ?? null,
      elapsedMs: elapsed(position),
      steps: replay.length,
    };
    if (!won(position)) return failure("NOT_WON", "The walkthrough did not win.", result);
    if (!hints) return succeed(result);
    const walkthroughHints = hints.finish();
    return walkthroughHints
      ? succeed({ ...result, walkthroughHints })
      : failure("NO_HINT_ROUTE", "Expected a bounded route with a step during the game.", result);
  }
  const clocks = playClocks(policy, world.behavior);
  if (world.rules.length) clocks.add("pack rules");
  const movable = new Set(
    initial.document.state.entities
      .filter((e) => ceilingOf(policy, e.archetypeId) !== "anchored")
      .map((e) => String(e.objectId)),
  );
  const objects = policy.entities.filter((item) => movable.has(item.id)).map((item) => item.id);
  // The parser supplies an implicit loss even in packs with no surrender rule.
  // Only a pack-authored outcome is a search target or trap.
  const raw = world.rawPolicy;
  const authored =
    "games" in raw && Array.isArray(raw.games) && raw.games.find((g) => g.id === game.id);
  const givingUp =
    !!authored?.givingUp &&
    (game.givingUp.result !== "neither" || game.givingUp.others !== "neither");
  const scope = actionScope(
    policy,
    game,
    players,
    objects,
    world.rules,
    givingUp,
    world.behavior.processes?.map((p) => p.firstAtMs) ?? [],
  );
  const outcomes = playOutcomes();
  const acts = new Set<string>();
  const positions = playPositions(clocks, policy);
  const uncertain = !world.trial && opening.answers.length > 0;
  const plan =
    shortest && !uncertain && !world.rules.length
      ? retrieval(policy, game, world.behavior, initial)
      : undefined;
  if (shortest && !plan)
    return failure("INCOMPLETE", "Cannot establish a retrieval bound for this game.", {
      complete: false,
      stopped: "unsupported retrieval dependencies",
    });
  const report = playReport(game, policy, limit, goals, [...(uncertain ? [] : initialAwards)]);
  const { visits } = report;
  const trialBudget = world.trial?.budget;
  const pending = new Map<number, Position>();
  let started = false;
  let foundWin = false;
  async function admit(position: Position) {
    if (hasWords && !ending(position)) await observeWords(position);
    const index = visits.length;
    const known = positions.find(position, index);
    if (known !== undefined) return known;
    if (index >= limit) return;
    if (trialBudget) {
      if (!trialBudget.remaining) return;
      trialBudget.remaining--;
    }
    const end = ending(position);
    const open = position.document.state.games?.open.find((g) => g.game === game?.id);
    started ||= !!open || !!end;
    visits.push({
      players: playerState(position),
      ...(position === initial && party.length && { party: [...party] }),
      awarded: open?.players.flatMap((player) => player.awarded) ?? [],
      elapsedMs: elapsed(position),
      won: won(position),
      ...(end && { ending: end.ending }),
      incoming: [],
    });
    foundWin ||= visits[index]!.won;
    report.observe(index, position);
    if (!end) pending.set(index, position);
    return index;
  }
  let stopped: string | undefined;
  const omitted = new Set<string>();
  if (!uncertain) await admit(initial);
  else {
    // One involuntary choice before the first act. All openings are at the
    // same breadth-first depth. Never turn a favourable deal into a strategy.
    visits.push({ awarded: [], elapsedMs: "0", won: false, incoming: [] });
    const starts: number[] = [];
    for (;;) {
      const to = await admit(initial);
      if (to === undefined) {
        stopped = "max-positions";
        break;
      }
      report.connect({
        from: 0,
        to,
        step: { kind: "setup", player: 1, outcomes: opening.answers },
        spaceId: null,
        seating: initial.seating,
        says: `Start as ${initial.seating[0]!.persona} (${initial.seating[0]!.roles.join(", ")})`,
        sources: opening.sources,
        durationMs: elapsed(initial),
        awards: [...initialAwards],
      });
      starts.push(to);
      const next = opening.next();
      if (!next) {
        outcomes.choice(0, starts);
        break;
      }
      if (starts.length >= limit) {
        stopped = "opening outcomes";
        break;
      }
      opening = next;
      if (await seat()) {
        stopped = "unsettled opening";
        break;
      }
    }
  }
  let attempts = 0;
  /** Oldest first. Half-way to its limit, a search for one win turns to the most points earned. */
  function* unexplored() {
    while (pending.size) {
      let [next] = pending.keys();
      if (witness && visits.length >= limit / 2)
        for (const index of pending.keys())
          if (visits[index]!.awarded.length > visits[next!]!.awarded.length) next = index;
      yield [next!, pending.get(next!)!] as const;
    }
  }
  search: for (const [from, position] of unexplored()) {
    if (stopped || (witness && foundWin)) break;
    pending.delete(from);
    if (plan && visits.length >= limit) {
      stopped = "max-positions";
      break;
    }
    let advanced = false;
    for await (const group of choices(
      position,
      policy,
      game,
      players,
      objects,
      scope,
      limit,
      (player) => world.menu(position, player, roles, scope.shove),
      (reason) => {
        // Keep exploring bounded choices so a second seat can accept the offer.
        omitted.add(reason);
      },
    )) {
      if (typeof group === "string") {
        stopped = group;
        break search;
      }
      if (world.trial && (group[0]?.kind === "join" || group[0]?.kind === "leave")) continue;
      if (plan && (group.length !== 1 || !plan.matches(from, group[0]!))) continue;
      const successors: number[] = [];
      let defaulted = false;
      let refused = false;
      for (const step of group) {
        let count = 0;
        for (
          let branches: PlayBranches | undefined = new PlayBranches();
          branches;
          branches = branches.next()
        ) {
          if (++count > limit) {
            stopped = "act outcomes";
            break search;
          }
          acts.add(
            "result" in step
              ? "try"
              : step.kind === "offer"
                ? step.act.kind
                : step.kind === "play"
                  ? "play-piece"
                  : step.kind,
          );
          if (step.kind === "offer" && typeof step.act.use === "string") acts.add(step.act.use);
          attempts++;
          const next = await play(position, step, branches);
          if (plan && branches.answers.length) {
            stopped = "uncertain retrieval outcome";
            break search;
          }
          if (next.stopped !== undefined) {
            if (!plan && step.kind === "offer") {
              omitted.add(next.stopped + ": " + step.act.kind);
              refused = true;
              continue;
            }
            stopped = next.stopped;
            break search;
          }
          if (!next.position) {
            // A missing piece settles this skill outcome without advancing the world.
            // It cannot guarantee progress and contributes no walkthrough step.
            if (group.length > 1 && next.refusal === "needs-piece") successors.push(from);
            else refused = true;
            if (step.kind === "move" && !step.result)
              report.blocked.push({ from, step, reason: next.refusal });
            continue;
          }
          if (next.defaultedGame && !("result" in step))
            defaulted ||=
              position.document.state.games?.open.some(
                (open) => open.game === game.id && open.gameId === next.defaultedGame,
              ) ?? false;
          const to = await admit(next.position);
          if (to === undefined) {
            stopped = "max-positions";
            break search;
          }
          const spaceId =
            position.document.state.visitors?.find(
              (v) => v.personaId === person(step.player, position).personaId,
            )?.spaceId ?? null;
          const fatalFor = next.position.document.state.visitors?.flatMap((v) => {
            if (
              v.needs?.health !== 0 ||
              v.needs.diedBy ||
              position.document.state.visitors?.find((other) => other.personaId === v.personaId)
                ?.needs?.health === 0
            )
              return [];
            for (let n = 1; n <= players; n++)
              if (v.personaId === person(n, position).personaId) return [n];
            return [];
          });
          const says =
            step.kind === "offer"
              ? (await world.menu(position, step.player, roles))?.find(
                  (offer) => offer.act === step.act,
                )?.says
              : undefined;
          report.connect(
            {
              ...(says && { says: `Player ${step.player}: ${says}` }),
              ...(players > 1 &&
                step.kind === "move" && { says: `Player ${step.player}: go ${step.exit}` }),
              ...(players > 1 &&
                (step.kind === "pickup" || step.kind === "drop") && {
                  says: `Player ${step.player}: ${step.kind === "pickup" ? "pick up" : "drop"} ${step.objectId}`,
                }),
              ...(step.kind === "leave" && { says: `Player ${step.player} leaves` }),
              ...(step.kind === "move" &&
                position.document.state.lifts?.some(
                  (l) =>
                    l.up &&
                    l.bearers.some(
                      (b) =>
                        b.kind === "persona" &&
                        b.personaId === person(step.player, position).personaId,
                    ),
                ) && { says: `Player ${step.player}: carry together ${step.exit}` }),
              from,
              to,
              step: branches.answers.length ? { ...step, outcomes: branches.answers } : step,
              ...(branches.answers.length && { sources: branches.sources }),
              ...(fatalFor?.length && { fatalFor }),
              ...(step.kind === "fatal" && {
                death: policy.playerNeeds?.setback ? "setback" : "final",
              }),
              spaceId,
              durationMs: (
                next.position.document.state.simulationTime - position.document.state.simulationTime
              ).toString(),
              awards: awards(next.position),
            },
            position,
            next,
          );
          if (witness && foundWin) break search;
          successors.push(to);
          advanced = true;
        }
      }
      if (successors.length && refused) {
        stopped = group.length > 1 ? "unsettled-skill" : "unsettled outcome";
        break search;
      }
      // A default fair result is replayable, but only the full set of skill
      // outcomes can prove that this act forces a win.
      if (!defaulted && group[0]?.kind !== "leave" && group[0]?.kind !== "join")
        outcomes.choice(from, successors);
      if (plan) break;
    }
    if (plan && !advanced) {
      stopped = "required retrieval act unavailable";
      break;
    }
    if (!advanced) visits[from]!.deadEnd = true;
  }
  if (witness && foundWin) {
    // A single favourable branch establishes possibility only.
    const { walkthrough, reached, elapsedMs } = report.finish(
      false,
      outcomes.forced(visits, false),
    );
    return succeed({
      search: "win",
      ending: reached[0],
      walkthrough,
      reached,
      elapsedMs,
      positions: visits.length,
      routes: { complete: false },
    });
  }
  if (!stopped && game.start.on === "event" && !started)
    stopped = `event not observed: ${game.start.type}`;
  if (plan && !stopped && (visits.length !== plan.minimum + 1 || !visits.at(-1)?.won))
    stopped = "retrieval bound not attained";
  if (!plan) for (const act of scope.acts) if (!acts.has(act)) omitted.add("untried act: " + act);
  if (!plan) stopped ??= omitted.values().next().value;
  const exhaustive = !plan && !stopped;
  const forced = outcomes.forced(visits, exhaustive);
  const summary = report.finish(exhaustive, forced);
  comparison?.(summary.routes);
  let incomplete = stopped
    ? "positions"
    : exhaustive && !summary.routes.complete
      ? "routes"
      : undefined;
  const seals = new Set(policy.fastenings?.filter((f) => f.sealed).map((f) => f.id));
  const sealedRoutes = [];
  if (!world.trial && !comparison && !plan && seals.size && !incomplete) {
    let lifted: typeof summary.routes | undefined;
    await check(
      options,
      seededPlayWorld(world.genesis.source, world.genesis.seed, true),
      undefined,
      worstCase,
      (routes) => {
        lifted = routes;
      },
    );
    if (!lifted?.complete) incomplete = "unsealed routes";
    for (const { kind, goal, routes } of lifted?.goals ?? [])
      for (const route of routes) {
        const sealedBy = [
          ...new Set(
            route.ways.flatMap((w) => (seals.has(w.past) && w.by === "force" ? [w.past] : [])),
          ),
        ];
        if (sealedBy.length) sealedRoutes.push({ kind, goal, route, sealedBy });
      }
  }
  if (incomplete && !stopped) stopped = incomplete + " incomplete";
  const result = {
    scope: {
      game: game.id,
      players,
      seated,
      ...audience,
      ...(role && { role }),
      acts: [...acts],
      objects,
    },
    forcedWin: forced(0),
    positions: visits.length,
    attempts,
    complete: !stopped,
    stopped: stopped ?? null,
    ...(!plan && omitted.size && { omitted: [...omitted] }),
    ...(plan && {
      search: "shortest",
      lowerBound: plan.bound,
      shortest: stopped ? null : plan.minimum,
    }),
    ...summary,
    ...(incomplete && { incomplete }),
    routes: {
      ...summary.routes,
      complete: summary.routes.complete && !incomplete,
      ...(seals.size && !plan && { sealedRoutes }),
    },
  };
  if (stopped) {
    if (plan) return failure("INCOMPLETE", "Shortest search stopped: " + stopped, result);
    const detail = clocks.size
      ? ` Clock-dependent play: ${[...clocks].join(", ")}.`
      : positions.detail();
    return failure(
      "INCOMPLETE",
      incomplete === "positions"
        ? `Search stopped before exhausting the listed acts.${detail}`
        : "Search incomplete: " + incomplete + ".",
      result,
    );
  }
  if (result.impossibleParty && !world.trial && !comparison && policy.bodies) {
    const { party, walk } = result.impossibleParty;
    const outcomes = walk[0]?.kind === "setup" ? (walk[0].outcomes ?? []) : [];
    const names = party.map((p) => p.body);
    let missingBody: string | undefined;
    const budget = { remaining: limit };
    // Changing just the body preserves the seat, equipment, roles and draw.
    trial: for (const { id } of policy.bodies) {
      if (names.includes(id)) continue;
      for (const { start } of party) {
        if (!budget.remaining) break trial;
        const trial = { game: game.id, start, body: id, outcomes, budget };
        const alternative = await check(
          { ...options, "--search": "win", "--game": game.id },
          seededPlayWorld(world.genesis.source, world.genesis.seed, false, undefined, trial),
        );
        if (alternative.status === "ok") {
          missingBody = id;
          break trial;
        }
      }
    }
    return failure(
      "TRAP",
      `Starting party (${names.join(", ")}) cannot win.` +
        (missingBody ? ` Missing body: ${missingBody}.` : ""),
      {
        ...result,
        impossibleParty: { ...result.impossibleParty, missingBody: missingBody ?? null },
      },
    );
  }
  if (worstCase && result.unforced)
    return failure("NOT_FORCED", "The players cannot guarantee a win against every reply.", result);
  if (!result.loss && result.missingPoints?.length)
    return failure(
      "UNREACHABLE",
      "Unreachable points: " + result.missingPoints.map((p) => p.goal).join(", "),
      result,
    );
  if (!result.loss && result.ordinary?.canWin === false)
    return failure("UNREACHABLE", "No win with ordinary skill results.", result);
  if (result.loss || result.reached.length < goals.length)
    return failure(
      result.loss ? "TRAP" : "UNREACHABLE",
      "A branch cannot win or a winning ending was never reached with the listed acts.",
      result,
    );
  return succeed(result);
}

/** Replays given steps, or a win kept under `wins/`, and keeps a new one with `--save`. */
async function walkthrough(options: Options, playSteps: PlaySteps): Promise<Outcome> {
  const { "--win": win, "--save": name, ...rest } = options;
  const pack = optionValue(options, "--pack");
  if (win !== undefined) {
    const extra = ["--game", "--steps", "--save", "--hints"].find((key) => options[key]);
    if (extra) return usage("MALFORMED_VALUE", extra, "--win replays what the file holds");
    const malformed = winName("--win", win);
    if (malformed) return malformed;
    const kept = await readWin(pack, win);
    if (!kept) return failure("WIN_UNREADABLE", `Cannot read wins/${win}.json as a saved win.`);
    return check(
      {
        ...rest,
        "--game": kept.game,
        "--steps": JSON.stringify(kept.steps.map(({ act }) => act)),
      },
      undefined,
      playSteps,
      false,
      undefined,
      { expected: kept.steps, steps: [] },
    );
  }
  for (const key of ["--game", "--steps"])
    if (options[key] === undefined)
      return usage("MISSING_OPTION", key, "give --game and --steps, or --win");
  if (name === undefined) return check(rest, undefined, playSteps);
  const malformed = winName("--save", name);
  if (malformed) return malformed;
  const steps: Win["steps"] = [];
  const outcome = await check(rest, undefined, playSteps, false, undefined, { steps });
  if (outcome.status !== "ok") return outcome;
  return (
    (await saveWin(pack, name, { game: optionValue(options, "--game"), steps })) ??
    succeed({ ...(outcome.result as object), saved: `wins/${name}.json` })
  );
}

/** Check the staged pack once at its opening, then search each game from that same seed. */
async function checkText(options: Options): Promise<Outcome> {
  const world = await playWorld(optionValue(options, "--pack"));
  if (!world.ok) return failed(world.error);
  const games = world.policy.games ?? [];
  if (!games.length) {
    const initial = {
      ...world.initial,
      seating: seating(world.policy, 1, { min: 1, max: 1 }, new PlayBranches()),
    };
    const joined = await world.act(initial, 1, "visitor.join", {});
    if (!joined.position)
      return failed({
        code: "JOIN_FAILED",
        path: "policy",
        message: joined.refusal ?? joined.stopped,
      });
    const action = { kind: "listen" };
    const heard = await world.act(joined.position, 1, "visitor.sense", { action });
    if (!heard.position)
      return failed({
        code: "STEP_FAILED",
        path: "policy",
        message: heard.refusal ?? heard.stopped,
      });
    return succeed({
      players: playerState(heard.position),
      walkthrough: [{ player: 1, ...action }],
    });
  }
  const reports = [];
  for (const game of games) {
    const outcome = await check({ ...options, "--game": game.id }, world);
    if (games.length === 1) return outcome;
    if (outcome.status !== "ok")
      return { ...outcome, result: { game: game.id, report: outcome.result } };
    reports.push({ game: game.id, report: outcome.result });
  }
  return succeed({ games: reports });
}

export function livingCommands(commands: Map<string, CommandSpec>, playSteps: PlaySteps) {
  commands.set("pack visible", {
    options: ["--pack"],
    optional: ["--look"],
    run: (options) =>
      readingOption("--pack", async () => {
        const { policy, state, environment } = await visitorPack(optionValue(options, "--pack"));
        const things = thingVocabulary(policy, state);
        const activities = Object.fromEntries(
          Object.entries(things).flatMap(([id, facts]) => {
            if (!facts.activity) return [];
            const options = residentActivities(policy, id);
            return options.length ? [[id, options]] : [];
          }),
        );
        const visible = {
          ...(Object.keys(activities).length && { activities }),
          visitor: visitorVocabulary(policy),
          things,
          places: placeVocabulary(policy, state, environment),
        };
        const file = options["--look"];
        if (file === undefined) return succeed(visible);
        return lookCoverage(file, visible, state);
      }),
  });
  commands.set("pack make", makeCommand);
  const run = (options: Options) =>
    readingOption("--pack", () => check(options, undefined, playSteps));
  commands.set(
    "pack from-text",
    fromText((options) => readingOption("--pack", () => checkText(options))),
  );
  commands.set("pack winnability", {
    options: ["--pack"],
    optional: ["--max-positions", "--game", "--steps", "--search"],
    run,
  });
  commands.set("pack winnability-worst-case", {
    options: ["--pack"],
    optional: ["--max-positions", "--game"],
    run: (options) => readingOption("--pack", () => check(options, undefined, playSteps, true)),
  });
  commands.set("pack walkthrough", {
    options: ["--pack"],
    optional: ["--game", "--steps", "--hints", "--save", "--win"],
    run: (options) => readingOption("--pack", () => walkthrough(options, playSteps)),
  });
  return commands;
}
