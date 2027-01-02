import type { LivingAction } from "./living-actions.js";

export type { LivingAction } from "./living-actions.js";

import type { ClientPresents } from "./media.js";
import { decodeNarrator } from "./narrator.js";
import { decodeNotebookChange, decodeNotebookPage } from "./notebook.js";
import type { KnownFrom } from "./reply-sources.js";
import { array, ContractDecodeError, integer, literal, record, string } from "./validation.js";
import { decodeVisitorPlaces } from "./visitor-map.js";

/** App evidence is never a world action or an engine charge. */
export const LIVING_REPORT_META = "clockgrove.dev/client-report";
export const LIVING_APPEND_META = "clockgrove.dev/append-model-calls";
interface AnswerMeasurements {
  elapsedMs?: number;
  answerBytes?: number;
}
export interface LivingCallBatch extends AnswerMeasurements {
  reportId: string;
  batchId: string;
  modelCalls: LivingReport["modelCalls"];
}
export interface LivingReport extends AnswerMeasurements {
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
    failed?: boolean;
    firstTextMs: number | null;
    input?: { privacyClass: "conversation" | "private_cognition"; text: string };
  }[];
}

type Player = { token: string };
/** What a turn may end with beside its words. `available` lists what this player can have. */
export type LivingTurnMedia =
  | Exclude<ClientPresents, "text">
  | "painting"
  | "strip"
  | "radio"
  | "available";
/** `presents` is what the app can show. Pictures and sound come only when it names them. */
type Shown = { presents?: ClientPresents };
type Turned = Shown & { turnMedia?: LivingTurnMedia };
/** A trusted program names its own `guest` in place of the player's `token`. */
type Caller = { token?: string; guest?: string };
type Entry = Caller & { name?: string };
/** A choice that still needs the player's input. */
type Form<T extends LivingAction> = T extends LivingAction ? Pick<T, "kind"> & Partial<T> : never;
export type LivingForm = Form<LivingAction>;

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
  play_worlds: Caller;
  play_invite: Player & {
    kind?: "play" | "watch";
    withdraw?: boolean;
    singleUse?: boolean;
    personId?: string;
  };
  play_remove: Player & { personId: string };
  play_leave: Player & { permanent?: boolean; stepOut?: boolean; peer?: string; follow?: string };
  play_look: Turned &
    Player & {
      roster?: boolean;
      placeId?: string;
      plot?: { plotId?: string; since?: string };
      clip?: string;
    };
  play_act: Turned &
    Player & {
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
  play_why: Shown &
    Player & {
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
  play_mute: Player & { personId: string };
  play_muted: Player;
  play_unmute: Player & { personId: string };
  play_notebook: Shown &
    Player & {
      about?: string;
      before?: string;
      beforeAct?: string;
      board?: boolean;
      gameId?: string;
    };
  /** What a character said they heard, or a stretch of a released game. */
  play_hear: Shown &
    Player & {
      sessionId?: string;
      sequence?: number;
      source?: number;
      gameId?: string;
      personId?: string;
      from?: number;
      until?: number;
    };
  /** One question at a time: every upload, one upload, an appeal, a search or the turn settings. */
  play_media: Player & {
    uploadId?: string;
    appealToken?: string;
    find?: string;
    pictures?: boolean;
    sound?: boolean;
  };
  /** `upload` is the file in base64, sent after every other argument. */
  play_media_send: Player & { kind: "photo" | "sound"; agree?: string; upload: string };
  play_media_delete: Player & { thingId?: string; item?: string; uploadId?: string };
  play_view_state: Player;
  play_view_act: Player & { action: LivingAction; key?: string };
  play_view_perceptions: Player & { after: number; waitMs?: number };
  /** The token alone reads the agreement. Other fields change it, only as the player asked. */
  news: Player & {
    on?: boolean;
    kinds?: readonly string[];
    timeZone?: string | null;
    quietHours?: { startMinute: number; endMinute: number } | null;
    limit?: number;
    handle?: string | null;
  };
  gazette: { day: number };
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

function finiteNumber(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new ContractDecodeError(path, "expected a finite number");
  return value;
}
const readAction = fields({
  kind: string,
  exit: maybe(string),
  text: maybe(string),
  thingId: maybe(string),
  target: maybe(string),
  personId: maybe(string),
});
const action: ReadField<LivingAction> = (value, path) => readAction(value, path) as LivingAction;
const nameFields = {
  id: string,
  name: maybe(string),
  description: maybe(string),
  proper: maybe(flag),
  article: maybe(string),
};
const named = fields(nameFields);
const person = fields({ id: string, name: string });
const thing = fields({
  ...nameFields,
  container: maybe(named),
  lit: maybe(flag),
  damageEventId: maybe(string),
});
const speech = fields({
  kind: string,
  text: string,
  private: maybe(flag),
  speaker: fields({ id: string, name: string, kind: string }),
});
const cue = fields({ cue: string, exit: maybe(string) });
const price = {
  money: string,
  unitPrice: integer,
  remaining: maybe(integer),
  renewsAt: maybe(string),
};
const stock = { ...price, stockId: string };
const piece = fields({
  ...nameFields,
  private: maybe(flag),
});
const form: ReadField<LivingForm> = (value, path) => readAction(value, path) as LivingForm;
const offered = fields({ act: form, says: string });
const tradePerson = fields({ id: maybe(string), name: string });
const tradeSide = fields({
  id: maybe(string),
  name: maybe(string),
  kind: maybe(string),
  quantity: maybe(integer),
});
const deliveryGoods = fields({
  objectId: maybe(string),
  kind: maybe(string),
  quantity: maybe(integer),
});
const land = fields({
  open: maybe(list(fields({ id: string, name: string, placeId: string, free: flag }))),
  growers: maybe(list(fields({ id: string, name: string, placeId: string, growerId: string }))),
  offers: maybe(
    list(
      fields({ id: string, from: tradePerson, to: tradePerson, give: tradeSide, want: tradeSide }),
    ),
  ),
  sources: maybe(list(fields({ id: string, name: string, water: integer }))),
  report: maybe(fields({ since: string, lines: list(string) })),
  plot: nullable(
    fields({
      id: string,
      name: string,
      holder: maybe(tradePerson),
      grower: maybe(tradePerson),
      helpers: maybe(list(fields({ id: maybe(string), name: string, uses: list(string) }))),
      crop: fields({ id: string, stage: nullable(string), food: integer, wetness: integer }),
      water: maybe(integer),
      food: maybe(integer),
      seeds: maybe(integer),
      fallow: maybe(flag),
      claim: maybe(fields({ lapsesAt: string, tending: list(string) })),
    }),
  ),
});
type Instruction = Extract<LivingAction, { kind: "stand" }>["instruction"];
const instruction: ReadField<Instruction> = (value, path) =>
  fields({ kind: string })(value, path) as Instruction;
const gameResult = choice("win", "loss", "neither");
const loss = fields({ kind: string, quantity: integer });
const skillResult = { test: string, result: string };
const replySource = fields({
  claim: string,
  words: string,
  hear: maybe(fields({ sessionId: string, sequence: integer, source: integer })),
});
function examinedValue(value: unknown, path: string) {
  if (Array.isArray(value)) return list(string)(value, path);
  return typeof value === "number" ? finiteNumber(value, path) : string(value, path);
}

// A settled entry in look.acts carries the same guest answer as the original call.
const committedFields = {
  changeNumber: maybe(string),
  revision: maybe(string),
  placeId: maybe(string),
  nextFreeAt: maybe(string),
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
  scoreChanges: maybe(
    list(
      fields({
        gameId: string,
        at: string,
        act: string,
        says: string,
        worth: integer,
        commandId: maybe(string),
        fromGameId: maybe(string),
        skill: maybe(fields(skillResult)),
      }),
    ),
  ),
  others: maybe(
    list(fields({ personaId: string, steppedOut: maybe(choice("live", "follow", "out")) })),
  ),
  clockChanges: maybe(list(fields({ act: string, elapsedMs: string }))),
  steppedOutBy: maybe(string),
  found: maybe(list(named)),
  lightChanged: maybe(flag),
  thingId: maybe(string),
  eventId: maybe(string),
  learned: maybe(list(string)),
  elementOutcomes: maybe(list(string)),
  fastening: maybe(string),
  lost: maybe(loss),
  after: maybe(string),
  crossing: maybe(fields({ spaceId: string })),
  skill: maybe(fields({ ...skillResult, happens: flag, words: string, source: maybe(string) })),
  answer: maybe(
    fields({
      characterId: maybe(string),
      outcome: string,
      reason: maybe(string),
      at: maybe(string),
    }),
  ),
  examined: maybe(
    fields({
      targetId: string,
      name: string,
      text: string,
      facts: list(
        fields({ fact: string, senses: list(string), value: examinedValue, words: string }),
      ),
    }),
  ),
  signs: maybe(
    fields({
      worn: list(string),
      injured: flag,
      ill: flag,
      treated: flag,
      dead: flag,
      causes: maybe(
        fields({
          injury: maybe(string),
          illness: maybe(string),
          treatment: maybe(string),
          death: maybe(string),
        }),
      ),
    }),
  ),
  ruling: maybe(
    fields({
      changed: maybe(flag),
      act: maybe(
        fields({
          kind: string,
          objectId: maybe(string),
          targetId: maybe(string),
          toolId: maybe(string),
          exit: maybe(string),
          containerId: maybe(string),
        }),
      ),
      reason: string,
      code: maybe(string),
      targetId: maybe(string),
      toolId: maybe(string),
      mark: maybe(integer),
      lost: maybe(loss),
      disclosure: maybe(fields({ voiceMode: string, text: string })),
    }),
  ),
  reply: maybe(
    nullable(
      fields({
        speaker: named,
        text: string,
        sources: maybe(
          list(
            (value, path) => replySource(value, path) as ReturnType<typeof replySource> & KnownFrom,
          ),
        ),
      }),
    ),
  ),
  /** The world's crisis referral, for the player themselves and nobody near. */
  referral: maybe(fields({ text: string, resource: string })),
  disclosure: maybe(string),
  saved: maybe(flag),
  undone: maybe(
    fields({ acts: integer, players: list(string), kept: list(string), spaceId: maybe(string) }),
  ),
  waitingFor: maybe(list(string)),
  simulationTime: maybe(string),
  restReason: maybe(string),
  allowSkip: maybe(flag),
  roused: maybe(string),
};
const look = fields({
  mode: maybe(choice("read_only", "paused")),
  you: maybe(fields({ id: string, name: string, kind: choice("visitor") })),
  leader: maybe(fields({ id: string, name: string, notice: maybe(string) })),
  watching: maybe(flag),
  undo: maybe(
    fields({ undoId: string, askedBy: maybe(string), needsYou: flag, saved: maybe(flag) }),
  ),
  restart: maybe(fields({ askedBy: maybe(string), privateWorldId: string, answer: string })),
  acts: maybe(
    list(
      fields({
        id: string,
        act: string,
        status: string,
        startsAt: maybe(string),
        ...committedFields,
        performed: maybe(fields({ kind: string, target: string })),
        code: maybe(string),
        reason: maybe(string),
        confirm: maybe(string),
        text: maybe(string),
        eventIds: maybe(list(string)),
      }),
    ),
  ),
  place: named,
  speech: maybe(list(speech)),
  things: list(thing),
  people: list(
    fields({ ...nameFields, kind: choice("visitor", "inhabitant"), carrying: maybe(list(person)) }),
  ),
  light: maybe(choice("dark", "illuminated", "ambient")),
  lightLeft: maybe(fields({ ...nameFields, left: integer, capacity: integer })),
  burning: maybe(list(string)),
  heard: maybe(
    list(
      fields({ sound: string, text: string, distanceM: maybe(finiteNumber), exit: maybe(string) }),
    ),
  ),
  withoutHearing: maybe(flag),
  pace: maybe(fields({ speedPercent: integer, says: string })),
  moves: maybe(integer),
  exits: list(fields({ ...nameFields, to: maybe(string) })),
  carried: maybe(list(thing)),
  load: maybe(fields({ band: string, words: string })),
  abilities: maybe(
    fields({
      body: string,
      needs: list(string),
      mendedBy: maybe(string),
      hands: maybe(integer),
      strength: maybe(string),
      reach: maybe(string),
      senses: maybe(list(string)),
      mends: maybe(list(string)),
      tiredness: maybe(fields({ limit: integer, restMs: integer })),
    }),
  ),
  loadGrams: maybe(integer),
  gifts: maybe(
    list(
      fields({
        id: string,
        incoming: flag,
        personId: string,
        personName: string,
        name: maybe(string),
      }),
    ),
  ),
  claims: maybe(
    list(fields({ spaceId: string, name: string, lapsesAt: string, notice: maybe(string) })),
  ),
  owners: maybe(
    list(
      fields({
        ...nameFields,
        whose: string,
        by: string,
        yours: maybe(flag),
        allowed: maybe(flag),
        lapsesAt: maybe(string),
        notice: maybe(string),
      }),
    ),
  ),
  settings: maybe(
    list(fields({ settingId: string, name: string, optionId: string, label: string })),
  ),
  proposals: maybe(
    list(
      fields({
        id: string,
        settingId: string,
        optionId: string,
        yes: integer,
        no: integer,
        closesAt: string,
        needed: integer,
        eligible: flag,
        reason: maybe(string),
      }),
    ),
  ),
  made: maybe(list(named)),
  recipeLimits: maybe(
    list(fields({ recipeId: string, name: string, remaining: integer, renewsAt: string })),
  ),
  counted: maybe(list(fields({ id: string, count: integer, unit: string }))),
  makes: maybe(list(person)),
  orders: maybe(
    list(
      fields({
        orderId: string,
        characterId: string,
        asked: string,
        givenAt: string,
        word: nullable(fields({ says: string, heardAt: string })),
        waiting: maybe(flag),
      }),
    ),
  ),
  deliveries: maybe(
    list(
      fields({
        private: flag,
        deliveryId: string,
        role: choice("debtor", "creditor"),
        other: fields({
          kind: choice("persona", "character"),
          personaId: maybe(string),
          objectId: maybe(string),
        }),
        promised: deliveryGoods,
        inReturn: maybe(deliveryGoods),
        storeId: maybe(string),
        deadline: string,
        status: choice("offered", "accepted"),
        offeredBy: maybe(choice("debtor", "creditor")),
        remaining: maybe(integer),
        dueSoon: maybe(flag),
      }),
    ),
  ),
  over: maybe(string),
  holding: maybe(
    fields({
      pieces: list(piece),
      others: maybe(list(fields({ id: string, name: string, count: integer }))),
      crossing: maybe(
        list(
          fields({
            holdingId: string,
            gameId: maybe(string),
            disposition: choice("keep", "return", "carry"),
            notice: string,
            private: flag,
          }),
        ),
      ),
      tables: maybe(
        list(
          fields({
            gameId: string,
            holdingId: string,
            piles: list(
              fields({ id: string, face: string, count: integer, pieces: maybe(list(piece)) }),
            ),
          }),
        ),
      ),
    }),
  ),
  holdChoices: maybe(list(offered)),
  useChoices: maybe(list(offered)),
  holdsFor: maybe(
    list(
      fields({
        holdId: string,
        agreed: flag,
        asker: person,
        helper: maybe(person),
        name: maybe(string),
      }),
    ),
  ),
  wayHelp: maybe(
    list(
      fields({
        exit: string,
        help: string,
        state: string,
        actions: list(form),
        personId: maybe(string),
        personName: maybe(string),
      }),
    ),
  ),
  lifts: maybe(
    list(
      fields({
        objectId: string,
        name: string,
        state: choice("carrying", "asked", "waiting"),
        people: integer,
        bearers: list(person),
        asked: maybe(list(person)),
        askedBy: maybe(person),
        actions: list(form),
      }),
    ),
  ),
  care: maybe(list(offered)),
  condition: maybe(
    fields({
      text: string,
      hunger: integer,
      thirst: integer,
      health: integer,
      wetness: integer,
      worn: list(string),
      hungry: flag,
      thirsty: flag,
      wet: flag,
      critical: flag,
      ill: flag,
      injured: flag,
      warm: flag,
      cold: flag,
      tired: flag,
      fatal: flag,
      thresholds: list(fields({ need: string, entered: flag, at: string })),
      harmQuestion: maybe(string),
      fatalQuestion: maybe(
        fields({
          question: string,
          yes: fields({ kind: choice("fatal"), confirm: string }),
          no: string,
        }),
      ),
    }),
  ),
  tiredness: maybe(fields({ level: integer, limit: integer })),
  knowHow: maybe(
    list(
      fields({
        id: string,
        name: string,
        source: maybe(string),
        writing: maybe(string),
        by: maybe((v: unknown, p: string) =>
          typeof v === "string" ? v : fields({ act: string, target: maybe(string) })(v, p),
        ),
      }),
    ),
  ),
  standing: maybe(fields({ private: flag, instruction: maybe(instruction), ended: maybe(string) })),
  fireCues: maybe(list(cue)),
  waterCues: maybe(list(cue)),
  waterLevels: maybe(list(fields({ level: integer, description: string }))),
  lightWords: maybe(string),
  visibleFacts: maybe(
    list(
      fields({
        subject: string,
        fact: string,
        value: string,
        words: string,
        senses: list(choice("sight")),
      }),
    ),
  ),
  elementFacts: maybe(
    list(
      fields({
        subject: string,
        fact: string,
        senses: list(string),
        words: string,
        value: (value: unknown, path: string) =>
          Array.isArray(value)
            ? list(string)(value, path)
            : typeof value === "number"
              ? value
              : string(value, path),
      }),
    ),
  ),
  self: maybe(fields({ wetness: integer, warm: flag, cold: flag })),
  elements: maybe(
    list(
      fields({
        id: string,
        heat: maybe(string),
        wetness: maybe(string),
        ash: maybe(flag),
        holds: maybe(string),
        amount: maybe(integer),
      }),
    ),
  ),
  saleStories: maybe(list(fields({ id: string, words: string }))),
  shopRefusals: maybe(
    list(
      fields({
        residentId: string,
        reason: string,
        stockId: maybe(string),
        offerId: maybe(string),
      }),
    ),
  ),
  shopOffers: maybe(
    list(
      fields({
        ...price,
        offerId: string,
        reason: maybe(string),
        residentId: string,
        purpose: string,
        name: string,
        goods: maybe(string),
        service: maybe(string),
        targetId: maybe(string),
      }),
    ),
  ),
  quotes: maybe(
    list(
      fields({
        ...stock,
        stockTag: maybe(string),
        speakers: list(fields({ id: string, reason: string })),
      }),
    ),
  ),
  stallFee: maybe(
    fields({
      amount: integer,
      money: string,
      paid: flag,
      durationMs: maybe(integer),
      until: maybe(string),
      notice: maybe(string),
    }),
  ),
  stalls: maybe(list(fields(stock))),
  actions: maybe(list(fields({ kind: string }))),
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
  gameScore: maybe(
    fields({
      id: string,
      game: string,
      score: integer,
      maximum: maybe(integer),
      result: maybe(choice("win", "loss", "neither")),
    }),
  ),
  assists: maybe(flag),
  may: maybe(
    fields({
      act: list(action),
      inputs: maybe(list(form)),
      refused: maybe(list(action)),
      needs: maybe(list(fields({ action, reason: string }))),
      undo: flag,
    }),
  ),
  time: maybe(fields({ moves: choice("play", "own"), running: flag, speed: maybe(finiteNumber) })),
  unobserved: maybe(record),
};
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
  title: maybe(string),
  worldNamePurpose: maybe(string),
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
  ...committedFields,
  act: maybe((value, path) =>
    typeof value === "string"
      ? value
      : fields({ status: choice("done", "declined"), reason: maybe(string) })(value, path),
  ),
  talkId: maybe(string),
  status: choice("committed", "waiting", "pending", "waited"),
  text: maybe(string),
  code: maybe(string),
  reason: maybe(string),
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
    ...fields({
      results: maybe(list(fields({ position: integer, words: string, outcome }))),
      stoppedAt: maybe(integer),
      untried: maybe(string),
    })(value, path),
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
const seat = fields({ id: string, name: string, you: maybe(flag) });
export type LivingEndingRule = { is: string; of?: LivingEndingRule | readonly LivingEndingRule[] };
/** What kind of thing decides an ending, never which thing, place, act or point. */
const endingRule: ReadField<LivingEndingRule> = (value, path) => {
  const { of } = fields({ is: string })(value, path) as LivingEndingRule;
  if (Array.isArray(of)) list(endingRule)(of, path + ".of");
  else if (of !== undefined) endingRule(of, path + ".of");
  return value as LivingEndingRule;
};
const played = {
  id: string,
  game: fields({ id: string, name: string, about: maybe(string) }),
  score: maybe(nullable(score)),
  players: list(
    fields({
      id: string,
      name: string,
      you: flag,
      status: maybe(string),
      agrees: maybe(flag),
      result: maybe(string),
      score: maybe(integer),
    }),
  ),
  lastRound: maybe(record),
};
const playing = fields({
  ...played,
  status: choice("gathering", "playing"),
  invited: list(seat),
  turn: nullable(
    fields({
      rule: string,
      player: maybe(seat),
      acts: maybe(integer),
      remainingMs: maybe(finiteNumber),
      round: maybe(integer),
      of: maybe(integer),
      asked: maybe(flag),
      done: flag,
      yours: maybe(record),
    }),
  ),
  tests: maybe(list(fields({ id: string, does: string }))),
  endsWhen: list(
    fields({
      by: choice("goal", "giving-up", "agreeing"),
      name: maybe(string),
      how: string,
      when: maybe(endingRule),
      who: maybe(choice("any", "all")),
      fewerThan: maybe(integer),
      result: gameResult,
      others: gameResult,
    }),
  ),
});
const ended = fields({
  ...played,
  ending: string,
  name: string,
  says: string,
  at: string,
  actor: maybe(person),
  /** Who believed what, once the ending releases it. */
  knowledge: maybe(
    fields({
      words: string,
      characters: list(
        fields({
          actor: string,
          facts: list(
            fields({ words: string, source: string, truth: nullable(flag), said: maybe(string) }),
          ),
        }),
      ),
      moments: list(record),
    }),
  ),
});
const offeredGame = { name: string, about: string };
const upload = fields({
  uploadId: string,
  kind: string,
  state: choice("checking", "passed", "refused", "unchecked"),
  outcome: maybe(string),
  reason: maybe(string),
  item: maybe(string),
  words: maybe(string),
  kept: maybe(string),
});
const quietHours = fields({ startMinute: integer, endMinute: integer });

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
      missed: maybe(flag),
    }),
  ),
});
const published = { eventId: string, category: string, text: string };
const publishedEvent = fields({
  ...published,
  why: fields({ causes: list(fields(published)), missed: maybe(flag) }),
});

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

/** A radio play collected by its id: the clip itself follows the answer as content. */
export const livingClip = fields({ clip: maybe(string), available: maybe(list(string)) });

export const compositeDisclosure = fields({
  madeBy: choice("ai"),
  digitalSourceType: choice("compositeWithTrainedAlgorithmicMedia"),
});

export const mediaTextMetadata = (value: unknown, path: string) =>
  "alt" in record(value, path)
    ? fields({
        alt: string,
        facts: maybe(
          fields({
            carried: list(string),
            lightLeft: maybe(fields({ name: string, left: integer, capacity: integer })),
            conditions: list(string),
            changes: list(string),
            compared: flag,
          }),
        ),
      })(value, path)
    : fields({ reason: string })(value, path);

const contentFields = {
  type: string,
  text: maybe(string),
  data: maybe(string),
  mimeType: maybe(string),
};
const wordsBlock = fields({ ...contentFields, _meta: maybe(mediaTextMetadata) });
const fileBlock = fields({ ...contentFields, _meta: maybe(compositeDisclosure) });
function contentBlock(value: unknown, path: string) {
  return record(value, path).type === "text" ? wordsBlock(value, path) : fileBlock(value, path);
}
/** Pictures, sound and longer words that follow an answer's own JSON. */
export const livingContent = list(contentBlock);

const playerMutes = fields({
  ...state,
  private: flag,
  muted: list(fields({ id: string, name: string })),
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
    plot: maybe(land),
    clip: maybe(string),
    available: maybe(list(string)),
    look,
    roster: maybe(list(fields({ id: string, name: string, leader: flag, watching: maybe(flag) }))),
  }),
  play_act: turn,
  play_why: fields({
    unknown: maybe(flag),
    unknownEventIndexes: maybe(list(integer)),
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
    reasonCode: maybe(string),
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
            ruling: maybe(string),
            modelStatus: maybe(string),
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
  play_games: fields({
    ...state,
    playing: list(playing),
    ended: list(ended),
    invitations: list(
      fields({
        id: string,
        game: fields({ id: string, ...offeredGame }),
        players: list(person),
        sideId: maybe(string),
      }),
    ),
    mayStart: list(
      fields({
        id: string,
        ...offeredGame,
        players: fields({ min: integer, max: integer }),
      }),
    ),
    over: nullable(string),
  }),
  play_undo: turn,
  play_recap: fields({
    historical: maybe(flag),
    ...state,
    opening: maybe(string),
    look,
    games: list(playing),
    latest: list(item),
    acts: maybe(list(pastAct)),
    earlierAct: maybe(string),
    earlier: maybe(string),
    places: maybe(decodeVisitorPlaces),
  }),
  play_mute: playerMutes,
  play_muted: playerMutes,
  play_unmute: playerMutes,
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
  /** The sound and its transcript follow the answer as content. */
  play_hear: fields({ ...state, reason: maybe(string) }),
  play_media: fields({
    ...state,
    notice: maybe(fields({ version: string })),
    agreed: maybe(flag),
    uploads: maybe(list(upload)),
    upload: maybe(upload),
    candidates: maybe(list(record)),
    pictures: maybe(flag),
    sound: maybe(flag),
  }),
  play_media_send: fields({ ...state, upload: maybe(upload), appealToken: maybe(string) }),
  play_media_delete: fields({
    ...state,
    erased: maybe(flag),
    thing: maybe(choice("withdrawn", "elsewhere", "standing")),
  }),
  play_view_state: fields({ ...view, available: maybe(list(string)) }),
  play_view_act: turn,
  play_view_perceptions: fields({
    items: list(item),
    speech: list(speech),
    perceived: list(string),
    next: integer,
  }),
  news: fields({
    on: flag,
    kinds: list(string),
    timeZone: nullable(string),
    quietHours: nullable(quietHours),
    limit: integer,
    handle: nullable(string),
    used: integer,
    offered: list(fields({ kind: string, description: string, staleAfterHours: finiteNumber })),
  }),
  gazette: fields({
    paper: fields({ name: string, masthead: string }),
    day: integer,
    items: list(
      fields({
        rank: integer,
        category: string,
        text: string,
        eventIds: list(string),
        names: list(person),
      }),
    ),
  }),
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
