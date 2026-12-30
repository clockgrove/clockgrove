import { decodeNarrator } from "./narrator.js";
import { decodeNotebookChange, decodeNotebookPage } from "./notebook.js";
import { array, ContractDecodeError, integer, literal, record, string } from "./validation.js";
import { decodeVisitorPlaces } from "./visitor-map.js";

/** App evidence is never a world action or an engine charge. */
export const LIVING_REPORT_META = "clockgrove.dev/client-report";
export interface LivingReport {
  reportId: string;
  tool: string;
  app: string;
  version: string;
  words?: string;
  modelCalls: readonly {
    feature: string;
    requestedModel: string;
    servedModel: string | null;
    inputTokens: number;
    outputTokens: number;
    /** The provider's USD amount, or null when it gave none. */
    costUsd: number | null;
    latencyMs: number;
    firstTextMs: number | null;
  }[];
}

type Player = { token: string };
type Entry = { token?: string; name?: string };
/** Acts are supplied by the world's registered families. Send a may.act choice unchanged. Supply missing fields only for may.inputs. */
export type LivingAction = {
  kind: string;
  exit?: string | undefined;
  text?: string | undefined;
  thingId?: string | undefined;
  target?: string | undefined;
  personId?: string | undefined;
  [field: string]: unknown;
};

/** Guest tool arguments before the MCP adapter adds program identity or presentation options. */
export interface LivingInputs {
  play_start: Entry & {
    entry?: "invited" | "one" | "anyone";
    time?: "play" | "own";
    key?: string;
    operation?: "restart" | "give-up";
    privateWorldId?: string;
    confirmation?: string;
    ticket?: string;
  };
  play_join: Entry & {
    invitation?: string;
    worldId?: string;
    worldName?: string;
    allowSkip?: boolean;
    ticket?: string;
  };
  play_worlds: { token?: string };
  play_invite: Player & {
    kind?: "play" | "watch";
    withdraw?: boolean;
    singleUse?: boolean;
    personId?: string;
  };
  play_remove: Player & { personId: string };
  play_leave: Player & { permanent?: boolean; stepOut?: boolean; peer?: string; follow?: string };
  play_look: Player & {
    roster?: boolean;
    placeId?: string;
    plot?: { plotId?: string; since?: string };
    clip?: string;
  };
  play_act: Player & {
    action?: LivingAction;
    words?: string;
    toolId?: string;
    /** The warned command these words confirm. */
    confirm?: string;
    targetId?: string;
    retry?: string;
    ticket?: string;
    key?: string;
  };
  play_why: Player & {
    refusalId?: string;
    eventIds?: readonly string[];
    day?: number;
    gameId?: string;
    thing?: string;
    damage?: boolean;
    before?: string;
    strip?: boolean | string;
  };
  play_hint: Player & {
    assists?: boolean;
    level?: "nudge" | "pointer" | "answer";
    gameId?: string;
    backTo?: string;
    preview?: boolean;
    history?: boolean;
    before?: string;
  };
  play_games: Player;
  play_undo: Player & {
    point?: "save" | "return";
    undoId?: string;
    answer?: "agree" | "decline" | "replace";
    key?: string;
  };
  play_recap: Player & { beforeAct?: string; before?: string; at?: string; map?: boolean };
  play_notebook: Player & {
    about?: string;
    before?: string;
    beforeAct?: string;
    board?: boolean;
    gameId?: string;
  };
  make_pass: Player;
  use_pass: { pass: string; endOld?: boolean };
}

type ReadField<T> = (value: unknown, path: string) => T;
const maybe =
  <T>(read: ReadField<T>) =>
  (value: unknown, path: string) =>
    value === undefined ? undefined : read(value, path);
const nullable =
  <T>(read: ReadField<T>) =>
  (value: unknown, path: string) =>
    value === null ? null : read(value, path);
const list =
  <T>(read: ReadField<T>) =>
  (value: unknown, path: string) =>
    array(value, path, read);
const choice =
  <const T extends string>(...choices: T[]) =>
  (value: unknown, path: string) =>
    literal(value, choices, path);
function flag(value: unknown, path: string) {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected boolean");
  return value;
}

type DecodedFields<T extends Record<string, ReadField<unknown>>> = {
  [K in keyof T]: ReturnType<T[K]>;
};

// Validate the common fields without stripping a world's own details or adding absent keys.
function fields<T extends Record<string, ReadField<unknown>>>(shape: T) {
  return (value: unknown, path: string) => {
    const input = record(value, path);
    for (const [key, read] of Object.entries(shape)) read(input[key], path + "." + key);
    return input as DecodedFields<T>;
  };
}

function speed(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new ContractDecodeError(path, "expected speed");
  return value;
}
const action: ReadField<LivingAction> = fields({
  kind: string,
  exit: maybe(string),
  text: maybe(string),
  thingId: maybe(string),
  target: maybe(string),
  personId: maybe(string),
});
const named = fields({ id: string, name: maybe(string), description: maybe(string) });
const speech = fields({
  kind: string,
  text: string,
  private: maybe(flag),
  speaker: fields({ id: string, name: string, kind: string }),
});
const look = fields({
  you: maybe(fields({ id: string, name: string, kind: choice("visitor") })),
  place: named,
  speech: maybe(list(speech)),
  things: list(named),
  people: list(named),
  residents: maybe(
    list(
      fields({
        id: string,
        name: string,
        kind: choice("inhabitant"),
        proper: maybe(flag),
        article: maybe(string),
        silent: maybe(flag),
      }),
    ),
  ),
  exits: list(named),
  inventory: maybe(list(string)),
  narrator: maybe(decodeNarrator),
});
const item = fields({
  eventIds: maybe(list(string)),
  category: string,
  private: maybe(flag),
  text: maybe(string),
  speech: maybe(speech),
});
const state = {
  assists: maybe(flag),
  may: maybe(
    fields({
      act: list(action),
      inputs: maybe(list(action)),
      refused: maybe(list(action)),
      needs: maybe(list(fields({ action, reason: string }))),
      undo: flag,
    }),
  ),
  time: maybe(fields({ moves: choice("play", "own"), running: flag, speed: maybe(speed) })),
  unobserved: maybe(record),
};
const gameResult = choice("win", "loss", "neither");
const view = {
  goals: maybe(
    list(
      fields({
        id: string,
        game: fields({ id: string, name: string, about: string }),
        endsWhen: list(
          fields({
            by: choice("goal"),
            how: string,
            who: choice("any", "all"),
            result: gameResult,
            others: gameResult,
          }),
        ),
      }),
    ),
  ),
  opening: maybe(string),
  ...state,
  perceived: maybe(list(string)),
  speech: maybe(list(speech)),
  look: maybe(look),
  items: maybe(list(item)),
  token: maybe(string),
};
const joined = {
  over: maybe(string),
  gameOver: maybe(string),
  ...view,
  token: string,
  personaId: maybe(string),
  howTo: maybe(string),
  narrator: maybe(nullable(decodeNarrator)),
  look,
};
const world = fields({ worldId: string, timelineId: string, spaceId: string });
export const livingStart = fields({
  ...joined,
  personaId: string,
  world,
  worldName: string,
  entry: choice("one", "invited", "anyone"),
  invitation: maybe(string),
  validUntil: maybe(string),
});
/** What a returning player is told of what is theirs. */
const away = fields({ since: string, lines: list(string) });
const joinAnswer = fields({
  ...joined,
  away: maybe(away),
  as: maybe(choice("play", "watch")),
  world: maybe(world),
  worldName: maybe(string),
  skipQuestion: maybe(string),
});
const change = fields({ ...state, token: string, status: choice("waiting", "agreed", "given-up") });
const confirm = fields({
  ...state,
  token: string,
  status: choice("confirm"),
  question: string,
  confirmation: string,
});
const refused = fields({
  refusalId: maybe(string),
  status: choice("refused"),
  code: string,
  reason: maybe(string),
  confirmation: maybe(string),
  correction: maybe(string),
  confirm: maybe(string),
  undoId: maybe(string),
});
const accepted = fields({
  endings: maybe(
    list(
      fields({
        gameId: string,
        game: string,
        ending: string,
        says: string,
        result: gameResult,
        score: integer,
      }),
    ),
  ),
  status: choice("committed", "waiting", "pending", "waited"),
  text: maybe(string),
  code: maybe(string),
  reason: maybe(string),
  saved: maybe(flag),
  retry: maybe(string),
  id: maybe(string),
});
const playedResult = fields({
  happens: flag,
  words: string,
  score: maybe(integer),
  ending: maybe(nullable(gameResult)),
});
const blockedResult = fields({ code: choice("needs-piece"), reason: string });
function stake(value: unknown, path: string) {
  return record(value, path).code === undefined
    ? playedResult(value, path)
    : blockedResult(value, path);
}
const preview = fields({
  status: choice("preview"),
  code: maybe(string),
  reason: maybe(string),
  stakes: fields({
    test: string,
    does: string,
    warning: maybe(fields({ code: choice("confirmation-required"), reason: string })),
    results: fields({ good: stake, fair: stake, poor: stake }),
  }),
});
const pastAct = fields({
  kind: string,
  operands: maybe(record),
  outcome: (value, path) => outcome(value, path),
});
function outcome(value: unknown, path: string) {
  const { status } = record(value, path);
  if (status === "preview") return preview(value, path);
  if (status !== "refused") return accepted(value, path);
  const denial = refused(value, path);
  return { ...denial, reason: denial.reason ?? denial.code };
}
function turn(value: unknown, path: string) {
  const seen = fields(view)(value, path);
  return {
    ...seen,
    refusalId: maybe(string)(record(value, path).refusalId, path + ".refusalId"),
    outcome: outcome(record(value, path).outcome, path + ".outcome"),
  };
}
const score = fields({
  name: string,
  yours: integer,
  shared: maybe(integer),
  changes: list(
    fields({ worth: integer, says: string, act: string, at: string, commandId: maybe(string) }),
  ),
});
const game = fields({
  id: string,
  score: maybe(nullable(score)),
  players: list(
    fields({ id: string, name: string, you: flag, result: maybe(string), score: maybe(integer) }),
  ),
  ending: maybe(string),
  says: maybe(string),
});

const perceivedEvent = fields({
  eventId: string,
  text: maybe(string),
  why: maybe(
    fields({
      reasonCode: string,
      modality: maybe(string),
      explanation: maybe(string),
      private: maybe(flag),
      causes: list(record),
    }),
  ),
});
const published = { eventId: string, category: string, text: string };
const publishedEvent = fields({ ...published, why: fields({ causes: list(fields(published)) }) });

// One answer can mix personal perceptions with citations from the public gazette.
function explainedEvent(value: unknown, path: string) {
  const event = record(value, path);
  if (event.why !== undefined && event.private === undefined && event.speech === undefined) {
    const why = record(event.why, path + ".why");
    if (why.reasonCode === undefined && why.modality === undefined)
      return publishedEvent(value, path);
  }
  return perceivedEvent(value, path);
}

export const livingInvitation = fields({
  ...state,
  kind: choice("play", "watch"),
  invitation: string,
  validUntil: string,
});
export const livingWithdrawal = fields({
  ...state,
  kind: choice("play", "watch"),
  withdrawn: flag,
});

/** The same structured answers at the world and app boundaries. */
export const livingAnswers = {
  play_start(value: unknown, path: string) {
    const { status } = record(value, path);
    if (status === undefined) return livingStart(value, path);
    return status === "confirm" ? confirm(value, path) : change(value, path);
  },
  play_join: joinAnswer,
  play_worlds: fields({
    private: flag,
    worlds: list(
      fields({
        name: string,
        worldId: string,
        keeper: flag,
        lastVisit: nullable(string),
        watching: maybe(flag),
        people: nullable(list(string)),
      }),
    ),
  }),
  play_invite(value: unknown, path: string) {
    return record(value, path).withdrawn === true
      ? livingWithdrawal(value, path)
      : livingInvitation(value, path);
  },
  play_remove: fields({ ...state, removed: flag }),
  play_leave: turn,
  play_look: fields({
    ...view,
    look,
    roster: maybe(list(fields({ id: string, name: string, leader: flag, watching: maybe(flag) }))),
  }),
  play_act: turn,
  play_why: fields({
    refusal: maybe(nullable(fields({ kind: string, operands: maybe(record), outcome: refused }))),
    ...state,
    events: maybe(list(explainedEvent)),
    entries: maybe(list(record)),
    changes: maybe(list(decodeNotebookChange)),
    shows: maybe(string),
    captions: maybe(list(string)),
    key: maybe(string),
    alt: maybe(string),
    reason: maybe(string),
    score: maybe(nullable(score)),
  }),
  play_hint(value: unknown, path: string) {
    const answer = fields({
      ...state,
      private: maybe(flag),
      history: maybe(
        list(
          fields({
            position: string,
            personaId: string,
            gameId: nullable(string),
            level: nullable(choice("nudge", "pointer", "answer")),
            text: string,
            cost: integer,
            outcome: choice("given", "quoted", "withheld", "refused"),
            ruling: string,
          }),
        ),
      ),
      earlier: maybe(string),
      hint: maybe(
        fields({
          text: string,
          gameId: maybe(string),
          level: maybe(choice("nudge", "pointer", "answer")),
          action: maybe(action),
          cost: maybe(integer),
          exits: maybe(list(string)),
        }),
      ),
    })(value, path);
    return { ...answer, outcome: maybe(outcome)(record(value, path).outcome, path + ".outcome") };
  },
  play_games: fields({ ...state, playing: list(game), ended: list(game) }),
  play_undo: turn,
  play_recap: fields({
    historical: maybe(flag),
    ...state,
    opening: maybe(string),
    look,
    games: list(game),
    latest: list(item),
    acts: maybe(list(pastAct)),
    earlierAct: maybe(string),
    earlier: maybe(string),
    places: maybe(decodeVisitorPlaces),
  }),
  play_notebook(value: unknown, path: string) {
    const { entries, earlier, partial } = record(value, path);
    const { version: _version, ...page } = decodeNotebookPage(
      {
        version: 1,
        entries,
        ...(earlier !== undefined && { earlier }),
        ...(partial !== undefined && { partial }),
      },
      path,
    );
    const did = fields({ ...state, acts: maybe(list(pastAct)), earlierAct: maybe(string) });
    return { ...did(value, path), ...page };
  },
  make_pass: fields({ pass: string, expiresAt: string }),
  use_pass: joinAnswer,
} satisfies Record<keyof LivingInputs, ReadField<object>>;

/**
 * A tool error may include the token needed to resume without creating a second identity. A name
 * held for personal details carries its tickets. One refused after `play_start` made the world
 * carries that world, to go on in it with `play_join`.
 */
const refusal = fields({
  error: string,
  reason: maybe(string),
  status: maybe(integer),
  token: maybe(string),
  why: maybe(string),
  outcome: maybe(string),
  kinds: maybe(list(string)),
  confirmation: maybe(string),
  correction: maybe(string),
  world: maybe(world),
  worldName: maybe(string),
  invitation: maybe(string),
  validUntil: maybe(string),
});

export function livingRefusal(value: unknown, path: string) {
  const input = record(value, path);
  // The MCP input validator uses code, while the guest handler uses error.
  const detail = refusal({ ...input, error: input.error ?? input.code }, path);
  return { ...detail, reason: detail.reason ?? detail.error };
}
