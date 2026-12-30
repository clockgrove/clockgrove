import { isDeepStrictEqual } from "node:util";
import { VISITOR_COMMONS, type VisitorOffer } from "../../application/src/index.js";
import { ContractDecodeError } from "../../contracts/src/index.js";
import {
  applyKeptClosures,
  applyKeptPoints,
  keptThroughUndo,
  samePerson,
} from "../../domain/src/index.js";
import { visitorHandle } from "../../kernel/src/index.js";
import { command, fillOffer } from "./play-actions.js";
import type { Act, ActInput, Game, Options, Step } from "./play-api.js";
import { PlayBranches } from "./play-branches.js";
import { Feedback } from "./play-feedback.js";
import { seating } from "./play-starters.js";
import { type Position, person, playWorld } from "./play-world.js";

const ARTICLE = String.raw`(?:(?:the|an?)\s+)?`;
const VERBS: readonly (readonly [RegExp, string])[] = [
  [/^(?:take|get|pickup|pick up) (?!.* out of )/u, "pick up "],
  [/^pick (.+) up$/u, "pick up $1"],
  [/^(?:examine|inspect|look at) /u, "look at "],
  [/^(?:drop|put down) /u, "put down "],
];
const words = (line: string) =>
  line
    .trim()
    .replace(/[.!]+$/u, "")
    .replace(/\s+/gu, " ")
    .toLowerCase();

/** One spelling for every accepted way to type a line, without its articles. */
function normalize(line: string) {
  let plain = words(line);
  for (const [from, to] of VERBS) plain = plain.replace(from, to);
  return plain.replace(/\b(?:the|an?) (?=\S)/gu, "");
}

type Terms = Readonly<Record<string, unknown>>;
type Policy = Extract<Awaited<ReturnType<typeof playWorld>>, { ok: true }>["policy"];
/** An act the menu lists, or one it does not, which the world answers itself. */
type Matched = VisitorOffer | { readonly raw: Terms };

/** Splits "the hermit: hello" into whom it names and the rest, in the typed case. */
function addressee(line: string, { id, name }: { id: string; name: string }) {
  const plain = name.replace(/^(?:the|an?)\s+/iu, "");
  for (const called of [plain, id]) {
    const pattern = called.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
    const text = new RegExp(`^(?:to\\s+)?${ARTICLE}${pattern}[\\s,:]+(.+)$`, "iu").exec(line)?.[1];
    if (text) return text;
  }
  return undefined;
}

function match(
  offers: readonly VisitorOffer[],
  line: string,
  policy: Policy,
  spaceId: string | null | undefined,
): Matched | "ambiguous" | undefined {
  const typed = line.trim();
  const spoken = /^(say|emote|whisper|ask)\s+(.+)$/iu.exec(typed);
  const verb = spoken?.[1]?.toLowerCase();
  if (spoken && (verb === "say" || verb === "emote"))
    for (const offer of offers) {
      const filled = offer.act.kind === verb && fillOffer(offer, { kind: verb, text: spoken[2] });
      if (filled) return filled;
    }
  const plain = normalize(typed);
  const open = offers.filter((o) => !o.unseen);
  const ready = open.flatMap((offer) => fillOffer(offer, offer.act) ?? []);
  const says = ready.filter((o) => normalize(o.says) === plain);
  const matches = says.length
    ? says
    : ready.filter(({ act }) => {
        if (
          plain === "look" &&
          act.kind === "examine" &&
          act.target === "here" &&
          act.sense === "look"
        )
          return true;
        if (
          act.kind === "move" &&
          typeof act.exit === "string" &&
          [act.exit, "go " + act.exit].some((s) => normalize(s) === plain)
        )
          return true;
        if (typeof act.label === "string" && normalize(act.label) === plain) return true;
        return words(Object.values(act).join(" ")) === words(typed) || act.kind === plain;
      });
  if (matches.length === 1) return matches[0];
  if (matches.length) return "ambiguous";

  const wait = /^(wait|rest)(?: for)? (\d+)(?: (minutes?|mins?|hours?))?$/u.exec(plain);
  if (wait) {
    const minutes = Number(wait[2]) * (wait[3]?.startsWith("h") ? 60 : 1);
    const terms = { kind: wait[1], minutes };
    return byValue(offers, terms) ?? { raw: terms };
  }
  for (const offer of open) {
    const amounts = Object.entries(offer.asks ?? {}).filter(([, ask]) => ask.kind === "amount");
    const number = /\b\d+\b/u.exec(plain)?.[0];
    if (amounts.length !== 1 || !number) continue;
    const line = normalize(offer.says);
    // "give some of the coins to ann" takes its number there, and any other line at its end.
    if (
      [line.replace(/\bsome\b/u, number), `${line} ${number}`, `${line} for ${number}`].includes(
        plain,
      )
    )
      return fillOffer(offer, { ...offer.act, [amounts[0]![0]]: Number(number) }, false);
  }
  if (spoken && verb) {
    const kind = verb === "ask" ? "talk" : "whisper";
    const listed = open.filter((o) => o.act.kind === kind);
    for (const item of policy.entities) {
      const text = addressee(spoken[2]!, item);
      if (!text) continue;
      const offer = listed.find((o) => o.act.to === item.id);
      const terms = { kind, to: item.id, text };
      return (offer && fillOffer(offer, terms)) ?? { raw: terms };
    }
  }
  const exit = policy.spaces
    .find((s) => s.id === spaceId)
    ?.exits.find(({ name }) => [name, "go " + name].some((s) => normalize(s) === plain));
  if (exit) return { raw: { kind: "move", exit: exit.name } };
  for (const [start, kind, field] of [
    ["pick up ", "pickup", "objectId"],
    ["put down ", "drop", "objectId"],
    ["look at ", "examine", "target"],
  ] as const) {
    if (!plain.startsWith(start)) continue;
    const name = plain.slice(start.length);
    const items = policy.entities.filter((e) => normalize(e.name) === name || e.id === name);
    if (items.length > 1) return "ambiguous";
    if (items[0]) return { raw: { kind, [field]: visitorHandle(policy, items[0]) } };
  }
  // The line of an act that still lacks what it asks for.
  return open.find((o) => o.act.kind === plain || normalize(o.says) === plain);
}

function byValue(offers: readonly VisitorOffer[], terms: Terms) {
  for (const offer of offers) {
    const filled = fillOffer(offer, terms, false);
    if (filled) return filled;
  }
  return offers.find((offer) => offer.asks && isDeepStrictEqual(offer.act, terms));
}

/** An act given by value, whether a flat step, an offered act or an act with its terms beside it. */
function termsOf(input: object): Terms | undefined {
  const { player: _, says: _says, asks: _asks, terms, act, ...flat } = input as Terms;
  const inner = flat.kind === "offer" ? act : terms;
  const all = {
    ...(flat.kind !== "offer" && flat),
    ...(inner && typeof inner === "object" ? inner : {}),
  } as Terms;
  return typeof all.kind === "string" ? all : undefined;
}

const FLAT = new Set(["move", "pickup", "drop", "put", "use", "light", "extinguish"]);
const SENSES = new Set(["listen", "touch", "smell", "taste"]);

const isFlat = (kind: string) => FLAT.has(kind) || SENSES.has(kind);

/** The command the menu would have sent for an act that it does not list. */
function unlisted(position: Position, terms: Terms, gameId: string | undefined) {
  const { kind, ...rest } = terms as { kind: string } & Terms;
  if (isFlat(kind)) return command(position, { player: 1, ...terms } as never, gameId, []);
  if (kind === "talk")
    return { type: "visitor.say", payload: { actorId: rest.to, text: rest.text } };
  if (kind === "whisper")
    return {
      type: "visitor.whisper",
      payload: { recipient: { kind: "character", characterId: rest.to }, text: rest.text },
    };
  if (["examine", "wait", "shove", "fasten", "unfasten", "force", "tear"].includes(kind))
    return { type: "visitor." + kind, payload: rest };
  if (kind === "rest") return { type: "visitor.wait", payload: { rest: true, ...rest } };
  if (["hit", "strike", "mend"].includes(kind))
    return { type: "visitor.use", payload: { action: terms } };
  if (["recall", "accept-gift"].includes(kind))
    return { type: "visitor.mobility", payload: { action: terms } };
  if (["eat", "drink", "wear", "remove", "treat"].includes(kind))
    return { type: "visitor.care", payload: { action: terms } };
  return { type: VISITOR_COMMONS, payload: { action: terms } };
}

const askedFor = (offer: VisitorOffer): NonNullable<Act["asks"]> => ({
  ...(offer.whole && { text: "words" as const }),
  ...Object.fromEntries(
    Object.entries(offer.asks ?? {}).map(([field, ask]) => [
      field,
      ask.kind === "one" || ask.kind === "some"
        ? Object.freeze(ask.of.map((one) => one.value))
        : ask.kind,
    ]),
  ),
});

export async function play(directory: string, options: Options = {}): Promise<Game> {
  const world = await playWorld(directory, true);
  if (!world.ok) throw new Error(world.error.code + ": " + world.error.message);
  const { policy, view, menu, perform } = world;
  const game =
    options.game === undefined
      ? policy.games?.[0]
      : policy.games?.find((g) => g.id === options.game);
  if (!game) throw new Error("Select a declared game");
  const others = game.players.min - (game.turns?.characters?.length ?? 0);
  if (others > 1)
    throw new Error(
      `The game "${game.id}" needs ${others} players. A script plays one, so it could never finish.`,
    );
  const seats = seating(policy, 1, game.players, new PlayBranches());
  const roles = seats[0]!.roles;
  async function present(position: Position, feedback: Feedback, walk: readonly object[]) {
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
    const offers = (await menu(position, 1, roles))?.filter((o) => o.act.kind !== "leave") ?? [];
    const place = view(position)?.place;
    const acts = ending
      ? []
      : offers
          .filter((o) => !o.unseen)
          .map((offer) =>
            Object.freeze({
              kind: offer.act.kind,
              says: offer.says,
              terms: Object.freeze({ ...offer.act }),
              ...((offer.asks || offer.whole) && { asks: Object.freeze(askedFor(offer)) }),
            }),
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
    return { position, step: Object.freeze(step), offers, walk: Object.freeze(walk) };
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
  const opening = await present(position, feedback, []);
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
    get steps() {
      return current.walk;
    },
    async act(input: ActInput, choices?: Options["choices"]) {
      const { step, offers, position } = current;
      if (step.ending) return refuse("game-ended", step.ending.says);
      const { state } = position.document;
      let found: Matched | "ambiguous" | undefined;
      if (typeof input === "string") {
        const { personaId } = person(1, position);
        const body = state.visitors?.find((v) => v.personaId === personaId);
        found = match(offers, input, policy, body?.spaceId);
      } else {
        const terms = input && typeof input === "object" ? termsOf(input) : undefined;
        found = terms && (byValue(offers, terms) ?? { raw: terms });
      }
      if (found === "ambiguous")
        return refuse("ambiguous", "Several offered acts match that. Pass one of them instead.");
      const unknown = () => refuse("not-understood", "Choose one of the offered acts.");
      if (!found) return unknown();
      if (!("raw" in found) && (found.asks || found.whole))
        return refuse(
          "needs-terms",
          `To ${found.says}, also give ${Object.keys(askedFor(found)).join(" and ")}.`,
        );
      const gameId = state.games?.open.find((g) => g.game === game.id)?.gameId;
      const terms: Terms = "raw" in found ? found.raw : found.act;
      const sent = "raw" in found ? unlisted(position, terms, gameId) : found;
      if (!sent) return unknown();
      if (busy) return refuse("busy", "Wait for the current act.");
      busy = true;
      try {
        const feedback = new Feedback(choices);
        let result: Awaited<ReturnType<typeof perform>>;
        try {
          result = await perform(position, sent.type, sent.payload, feedback);
        } catch (error) {
          // The world cannot read an act with an unknown kind or malformed terms.
          if (error instanceof ContractDecodeError) return unknown();
          throw error;
        }
        if (!result.position)
          return refuse(
            result.refusal ?? result.stopped ?? "confirmation-required",
            feedback.reason,
          );
        const next = await present(result.position, feedback, [
          ...current.walk,
          Object.freeze({
            player: 1,
            ...(["move", "pickup", "drop"].includes(String(terms.kind)) ||
            ("raw" in found && isFlat(String(terms.kind)))
              ? terms
              : { kind: "offer", act: terms }),
          }),
        ]);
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
            before.walk,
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
