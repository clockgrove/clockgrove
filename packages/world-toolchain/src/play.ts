import { VISITOR_COMMONS, type VisitorOffer } from "../../application/src/index.js";
import {
  applyKeptClosures,
  applyKeptPoints,
  keptThroughUndo,
  samePerson,
} from "../../domain/src/index.js";
import { validSpeechText } from "../../kernel/src/index.js";
import type { Act, Game, Options, Step } from "./play-api.js";
import { PlayBranches } from "./play-branches.js";
import { Feedback } from "./play-feedback.js";
import { seating } from "./play-starters.js";
import { type Position, person, playWorld } from "./play-world.js";

const normalize = (line: string) => line.trim().replace(/\s+/gu, " ").toLowerCase();

function match(offers: readonly VisitorOffer[], line: string, speech: readonly VisitorOffer[]) {
  const spoken = /^(say|emote)\s+(.+)$/iu.exec(line.trim());
  if (spoken) {
    const offer = speech.find(
      (o) => o.whole === "text" && o.act.kind === spoken[1]?.toLowerCase() && !o.unseen,
    );
    if (!offer || !validSpeechText(spoken[2])) return;
    return { ...offer, payload: { ...offer.payload, text: spoken[2] } };
  }
  const words = normalize(line);
  const matches = offers.filter(({ act, says }) => {
    if (normalize(says) === words) return true;
    if (words === "look" && act.kind === "examine" && act.target === "here" && act.sense === "look")
      return true;
    if (
      act.kind === "move" &&
      typeof act.exit === "string" &&
      [act.exit, "go " + act.exit].some((s) => normalize(s) === words)
    )
      return true;
    if (typeof act.label === "string" && normalize(act.label) === words) return true;
    return normalize(Object.values(act).join(" ")) === words || act.kind === words;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export async function play(directory: string, options: Options = {}): Promise<Game> {
  const world = await playWorld(directory, true);
  if (!world.ok) throw new Error(world.error.code + ": " + world.error.message);
  const { policy, view, menu, perform } = world;
  const game =
    options.game === undefined
      ? policy.games?.[0]
      : policy.games?.find((g) => g.id === options.game);
  if (!game) throw new Error("Select a declared game");
  const seats = seating(policy, 1, game.players, new PlayBranches());
  const roles = seats[0]!.roles;
  async function present(position: Position, feedback: Feedback) {
    const identity = person(1, position);
    const { games, simulationTime } = position.document.state;
    const ended = games?.ended.find(
      (g) => g.game === game?.id && g.players.some((p) => samePerson(p, identity)),
    );
    const seat = ended?.players.find((p) => samePerson(p, identity));
    const open = games?.open.find((g) => g.game === game?.id);
    const score = seat?.score ?? open?.players.find((p) => samePerson(p, identity))?.score ?? 0;
    const how = game?.endings.find((e) => e.id === ended?.ending)?.how;
    const ending =
      ended && seat
        ? {
            id: ended.ending,
            name: ended.name,
            says: ended.says,
            result: seat.result,
            ...(how && { how }),
          }
        : undefined;
    const offers =
      (await menu(position, 1, roles))?.filter(
        (o) => !o.unseen && !o.asks && !o.whole && !o.resident && o.act.kind !== "leave",
      ) ?? [];
    const place = view(position)?.place;
    const acts = ending
      ? []
      : offers.map(({ act, says }) =>
          Object.freeze({ kind: act.kind, says, terms: Object.freeze({ ...act }) }),
        );
    const messages = [...feedback.messages];
    if (place) messages.push(place.description);
    if (ending) messages.push(ending.says);
    const step: Step = {
      time: simulationTime,
      ...(place && { place: { ...place } }),
      acts: Object.freeze(acts),
      messages,
      score,
      points: feedback.points,
      decisions: feedback.decisions,
      ...(ending && { ending }),
    };
    return { position, step: Object.freeze(step), offers };
  }
  const feedback = new Feedback(options.choices);
  const joined = await perform({ ...world.initial, seating: seats }, "visitor.join", {}, feedback);
  if (!joined.position) throw new Error(joined.refusal ?? joined.stopped ?? "Cannot join");
  let position = joined.position;
  if (game.start.on === "players") {
    const started = await perform(
      position,
      VISITOR_COMMONS,
      { action: { kind: "game-start", game: game.id } },
      feedback,
    );
    if (!started.position) throw new Error(started.refusal ?? started.stopped ?? "Cannot start");
    position = started.position;
  }
  const opening = await present(position, feedback);
  let current = opening;
  let busy = false;
  const history: { before: typeof opening; facts: Feedback["facts"] }[] = [];
  const retained = world.behavior.stances?.subjects.filter((subject) => subject.undo === "kept");
  function refuse(code: string, reason = code): Step {
    return {
      ...current.step,
      points: [],
      decisions: [],
      messages: [reason],
      refusal: { code, reason },
    };
  }
  return {
    get current() {
      return current.step;
    },
    async act(input: Act | string, choices?: Options["choices"]) {
      const { step, offers, position } = current;
      if (step.ending) return refuse("game-ended", step.ending.says);
      const offer =
        typeof input === "string"
          ? match(offers, input, view(position)?.acts ?? [])
          : offers[step.acts.indexOf(input)];
      if (!offer) return refuse("not-understood", "Choose one of the offered acts.");
      if (busy) return refuse("busy", "Wait for the current act.");
      busy = true;
      try {
        const feedback = new Feedback(choices);
        const result = await perform(position, offer.type, offer.payload, feedback);
        if (!result.position)
          return refuse(
            result.refusal ?? result.stopped ?? "confirmation-required",
            feedback.reason,
          );
        const next = await present(result.position, feedback);
        history.push({ before: current, facts: feedback.facts });
        // Private worlds retain the last hundred acts (docs/protocols/undo.md).
        if (history.length > 100) history.shift();
        current = next;
        return current.step;
      } finally {
        busy = false;
      }
    },
    async undo() {
      if (busy) return refuse("busy", "Wait for the current act.");
      const previous = history.at(-1);
      if (!previous) return refuse("nothing-to-undo", "There is no earlier act.");
      const { before, facts } = previous;
      const { document } = before.position;
      const kept = keptThroughUndo(policy.games, document.state.games, facts);
      const closures =
        current.position.document.state.stances?.closed.filter(
          (one) =>
            retained?.some((subject) => subject.id === one.subjectId) &&
            !document.state.stances?.closed.some((old) => old.id === one.id),
        ) ?? [];
      busy = true;
      try {
        if (kept.length || closures.length) {
          const state = applyKeptClosures(applyKeptPoints(document.state, kept), closures);
          const feedback = new Feedback();
          const identity = person(1, before.position);
          for (const point of kept) {
            if (!samePerson(point, identity)) continue;
            const says = point.credit?.says ?? point.points;
            feedback.points.push({ id: point.points, worth: point.worth, says });
            feedback.messages.push(says);
          }
          for (const closure of closures) {
            const subject = retained?.find((s) => s.id === closure.subjectId);
            feedback.messages.push(`The subject “${subject?.asked[0]}” stays closed.`);
          }
          current = await present(
            { ...before.position, document: { ...document, state } },
            feedback,
          );
          // A further undo crosses this receipt as well as the preceding act.
          if (kept.length)
            history.at(-2)?.facts.push({
              action: "undone",
              acts: 1,
              players: [identity.principalId],
              kept,
              engine: { modelCalls: 0, sent: 0 },
            });
        } else current = before;
        history.pop();
        return current.step;
      } finally {
        busy = false;
      }
    },
    startOver() {
      if (busy) return refuse("busy", "Wait for the current act.");
      history.length = 0;
      current = opening;
      return current.step;
    },
  };
}
