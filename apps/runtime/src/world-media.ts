import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { bandText, buildView, decodeAnswer, type TurnAnswer } from "@clockgrove/client";
import {
  type ClientPresents,
  DEFAULT_READER,
  fitCaption,
  MAX_SHOWN_BYTES,
  type MediaKind,
  mediaEntitlements,
  mediaProviderRefusal,
  type PictureArt,
  paintingKey,
  paintingScene,
} from "@clockgrove/contracts";
import { turnNarrator } from "@clockgrove/contracts/client";
import { broughtObjectId } from "@clockgrove/kernel";
import { now } from "./clock.js";
import { actSubjects, type PaintingLayout, paintingSubject } from "./close-up.js";
import { message } from "./guest-tools/schema.js";
import {
  admissionCause,
  type MakingCause,
  makingCause,
  notice,
  playerReason,
} from "./media-failure.js";
import { readCapped } from "./player-media.js";
import { type Recordings, sendWithSounds, splitSounds } from "./sound-shelf.js";
import { BOARD_CALLS, type JobCalls } from "./space-spend.js";
import type { RuntimeScope, TurnLook } from "./types.js";
import type { MediaRequest, Outcome, ShelfPrivacy, worldMediaStore } from "./world-media-store.js";

/** Trusted settings only. Files are the relative assets referenced by the author's look and sound set. */
export interface WorldMediaSettings extends PictureArt {
  digest?: string;
  shipped?: { digest: string; painter: string };
  shippedOnly?: boolean;
  pictureLookDigest?: string;
  paintingLayout?: PaintingLayout;
  look?: object;
  set?: Record<string, string>;
  files?: Record<string, string>;
  paid?: { allowanceMicrousd: number; limitMicrousd: number; making: object };
}

export interface PaidJob {
  scope: RuntimeScope;
  request: Omit<MediaRequest, "allowed">;
  input: string;
}

// Route both free forms to the warmed slot. Frame identity still includes the entire view.
function playerSlot(holder: string) {
  return createHash("sha256").update(holder).digest("hex");
}

export function warmMedia(
  factory: WorldMedia | undefined,
  context: { principalId: string; personaId?: string },
  choices: () => Promise<Partial<import("./turn-radio.js").TurnChoices> | undefined>,
) {
  if (!factory?.warm) return;
  const warm = factory.warm;
  void factory.retain(async () => {
    try {
      const saved = await choices();
      if (saved?.pictures === true || saved?.sound === true)
        await warm(playerSlot(JSON.stringify([context.principalId, context.personaId])));
    } catch {
      // A later render can start the slot itself.
    }
  });
}

export interface WorldMedia {
  warm?(key: string): Promise<void>;
  assets?: { get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> };
  dispatchTurn?(key: string, job: FreeJob): Promise<FreeResult>;
  dispatch?(job: PaidJob): Promise<{ result: Outcome }>;
  /**
   * Starts a job that may outlive the answer and keeps it alive. It opens its own connection: on the
   * turn's, a query still open would fail the close and lose the whole look.
   */
  retain<T>(start: () => Promise<T>): Promise<T>;
  settings: WorldMediaSettings;
  service: { fetch: typeof fetch };
  store(scope: RuntimeScope): ReturnType<typeof worldMediaStore>;
}

type Form = "pictures" | "painting" | "strip" | "sound" | "radio";
const labels = {
  pictures: "Picture",
  painting: "Painting",
  strip: "Comic strip",
  sound: "Sound clip",
  radio: "Radio play",
};
const discarded = "The world took too long. Nothing was kept.";
const kinds = {
  pictures: "picture",
  painting: "picture",
  strip: "comic_strip",
  sound: "ambient_sound",
  radio: "voice",
} as const;
const text = (text: string, alt?: string) => ({
  type: "text" as const,
  text,
  ...(alt && { _meta: { alt } }),
});
const bandDescription = (words: string) => text(`Band description: ${words}`, words);
/** The players a turn's words name, wherever they are, as a recording spells them. */
function namedIn(turn: object, players: readonly string[]) {
  const plain = (words: string) => words.normalize("NFC").replace(/\s+/gu, " ");
  const words: string[] = [];
  JSON.stringify(turn, (_, value: unknown) => {
    if (typeof value === "string") words.push(value);
    return value;
  });
  const said = plain(words.join("\n"));
  const { display } = turnNarrator([]);
  const names = new Set(players.flatMap((name) => [name, display(name, "")]).map(plain));
  return [...names].filter((name) => name !== "" && said.includes(name)).sort();
}
type Grant = { allowed: readonly MediaKind[]; granted: readonly MediaKind[] | undefined };
/** The moments with captions the factory can letter. A cut one never holds part of a player's name. */
const lettered = (moments: readonly object[], players: readonly string[]) =>
  moments.map((moment) =>
    "caption" in moment
      ? { ...moment, caption: fitCaption(String(moment.caption), players) }
      : moment,
  );
type Turn = {
  started?: number;
  drawingFallback?: boolean;
  scope: RuntimeScope;
  holder: string;
  grant(): Promise<Grant>;
  presents: ClientPresents;
  answer: object;
  before?: object;
  seen?: readonly string[];
  bandHistory?(): Pick<Turn, "before" | "seen"> | undefined;
  door?: boolean;
  radio?: object;
  sourceEvents?: readonly string[];
  board?: object;
  memory?: object;
  clip?: string;
  pending?(id: string): void;
  /** The answer holds a picture, or its description, made from `before`. */
  pictured?(): void;
  comparison?: TurnLook;
  collected?(look: TurnLook): Promise<void>;
  story(): Promise<
    readonly object[] | { moments: readonly object[]; sourceEvents: readonly string[] } | undefined
  >;
  /** Players' names, which the factory keeps from its models. */
  players?(): Promise<readonly string[]>;
  shelfPrivacy?: ShelfPrivacy & {
    privateLight?: boolean;
    privateSubjects?: readonly { handle: string; source?: string }[];
  };
  focus?: readonly string[];
  lastAct?: object | undefined;
  automatic: boolean;
};

/** A find outside the detail cannot make it personal. Keep original ids for erasure. */
function paintingPrivacy(
  privacy: Turn["shelfPrivacy"],
  part: TurnAnswer | undefined,
): ShelfPrivacy {
  if (!privacy) return { personal: false, personas: [], things: [] };
  const { privateSubjects, privateLight, ...whole } = privacy;
  if (!part?.look.ok || !privateSubjects) return whole;
  const handles = new Set([
    ...part.people.map((p) => p.id),
    ...part.look.entities.flatMap((e) => (e.container ? [e.id, e.container.id] : [e.id])),
  ]);
  const included = privateSubjects.filter((s) => handles.has(s.handle));
  const personas = part.people.some((p) => p.kind === "visitor") ? whole.personas : [];
  return {
    ...whole,
    personas,
    things: included.flatMap((s) => (s.source ? [s.source] : [])),
    personal: !!privateLight || !!included.length || !!personas.length,
  };
}

function gate(form: Form, { allowed, granted }: Grant) {
  return mediaEntitlements(allowed, granted, { presents: "both", budgetSpent: false })[kinds[form]];
}

export function paints(settings: WorldMediaSettings) {
  return !!settings.paid && "painter" in settings.paid.making;
}

export function availableMedia(factory: WorldMedia | undefined, grant: Grant) {
  if (!factory) return [];
  const { look, paid } = factory.settings;
  return (Object.keys(kinds) as Form[]).filter((form) => {
    if (!gate(form, grant).allowed) return false;
    if (form === "sound") return look && "sounds" in look;
    if (form === "radio") return paid && look && "radio" in look;
    return (
      form === "pictures" ||
      (form === "painting" && !!factory.settings.shipped) ||
      paints(factory.settings)
    );
  });
}

/** The provider calls a finished command says it made. */
export const callsOf = (calls: unknown) =>
  typeof calls === "number" && Number.isSafeInteger(calls) && calls >= 0 ? calls : undefined;

type MediaContent = (
  | NonNullable<ReturnType<typeof blocksFor>>[number]
  | ReturnType<typeof notice>
)[];

function unpack(frame: Uint8Array, audio: boolean, clip: boolean, painting = false) {
  const end = frame.indexOf(10);
  if (end < 0) throw new Error("Missing command header");
  const header = JSON.parse(new TextDecoder().decode(frame.subarray(0, end))) as Record<
    string,
    unknown
  >;
  const bytes = frame.subarray(end + 1);
  const spentMicrousd =
    typeof header.spentMicrousd === "number" ? header.spentMicrousd : ("unknown" as const);
  const providerRefusal = mediaProviderRefusal(header.providerRefusal);
  const panels = header.panels;
  let content: MediaContent | undefined;
  if (!audio && Array.isArray(panels)) {
    if (panels.length < 3 || panels.length > 6) throw new Error("Invalid strip size");
    // Only an assembled fallback can stand in for a rejected panel.
    const refused = panels.find(
      (panel) => panel.why && (panel.painted !== false || !hasDrawing(panel.why)),
    );
    if (refused)
      return {
        spentMicrousd,
        providerRefusal,
        calls: callsOf(header.calls),
        why: refused.why,
        content: undefined,
      };
    let offset = 0;
    content = panels.flatMap((panel) => {
      const length = panel.length;
      if (!Number.isSafeInteger(length) || length <= 0 || offset + length > bytes.length)
        throw new Error("Invalid strip panel");
      const blocks = blocksFor(panel, bytes.subarray(offset, offset + length), false);
      if (!blocks) throw new Error("Missing strip panel");
      offset += length;
      return panel.why ? [notice("Painting", playerReason(panel.why)), ...blocks] : blocks;
    });
    if (offset !== bytes.length) throw new Error("Unexpected strip bytes");
  } else content = blocksFor(header, bytes, audio, clip, painting);
  return {
    spentMicrousd,
    providerRefusal,
    calls: callsOf(header.calls),
    reader: header.reader,
    qualifiedReader: header.qualifiedReader,
    checkFailure: header.checkFailure ?? header.why,
    partialFailure: Array.isArray(panels) ? panels.find((panel) => panel.why)?.why : undefined,
    painted: header.painted === true,
    why: header.why ?? header.error,
    content,
  };
}

// Authored clips carry timed words. A performed line must also identify its speaker.
function transcriptWords(lines: unknown, clip: boolean) {
  if (!Array.isArray(lines)) return;
  const text: string[] = [];
  for (const line of lines) {
    if (
      !line ||
      !Number.isFinite(line.start) ||
      !Number.isFinite(line.end) ||
      line.start < 0 ||
      line.end < line.start
    )
      return;
    if (typeof line.name === "string" && line.name.trim()) text.push(line.name);
    else if (typeof line.words === "string" && line.words.trim()) {
      if (clip) text.push(line.words);
      else if (typeof line.speaker === "string" && line.speaker.trim())
        text.push(`${line.speaker}: ${line.words}`);
      else return;
    } else return;
  }
  return text.join(" ");
}

function blocksFor(
  header: Record<string, unknown>,
  bytes: Uint8Array,
  audio: boolean,
  clip = false,
  painting = false,
) {
  const mimeType = header.type;
  const words = audio ? transcriptWords(header.transcript, clip) : header.alt;
  const valid =
    typeof mimeType === "string" &&
    (audio ? mimeType === "audio/mpeg" : /^image\/(png|jpeg|webp)$/u.test(mimeType)) &&
    typeof words === "string" &&
    words.trim() &&
    bytes.length > 0 &&
    bytes.length <= MAX_SHOWN_BYTES;
  return valid
    ? [
        text(
          (audio
            ? "Clip transcript: "
            : header.painted === true && painting
              ? ""
              : "Picture description: ") + words,
          audio ? undefined : words,
        ),
        {
          type: audio ? ("audio" as const) : ("image" as const),
          mimeType,
          data: Buffer.from(bytes).toString("base64"),
          ...(!audio &&
            header.madeBy === "ai" &&
            header.digitalSourceType === "compositeWithTrainedAlgorithmicMedia" && {
              _meta: { madeBy: header.madeBy, digitalSourceType: header.digitalSourceType },
            }),
        },
      ]
    : undefined;
}

/** A job's input with what its admission said: a reader already tried, and the most calls it may make. */
export function admittedInput(input: string, qualifiedReader?: string, limitCalls?: number) {
  return qualifiedReader || limitCalls
    ? `${JSON.stringify({ ...JSON.parse(input), qualifiedReader, limitCalls })}\n`
    : input;
}

const LINES = new Set(["text", "description"]);
const NAMES = new Set(["name", "holder"]);
/**
 * The provider calls a paid job may make, which the factory holds it to. A picture tries its reader on
 * a board, paints and reads back, each reading once more if it fails. The store takes the board's off for
 * a reader that has passed it. A play speaks and checks each
 * piece of its words, once more if one was misheard, and makes the sounds its set lacks.
 */
function jobCalls(turn: Turn, pictures: number, audio: boolean, making: object): JobCalls {
  if (!audio)
    return { least: BOARD_CALLS.least + 2 * pictures, most: BOARD_CALLS.most + 3 * pictures };
  // At most 16 sounds in a memory (`radio/memory.ts`).
  if (turn.memory) return { least: 1, most: 16 };
  const { maxMicrousd } = (making as { speech?: { maxMicrousd?: number } }).speech ?? {};
  // The factory cuts a line at 200 characters, or at what its speech price covers (30 µUSD a byte).
  const piece = Math.max(1, Math.min(200, Math.floor((maxMicrousd ?? 6000) / 30)));
  let lines = 1;
  let bytes = 0;
  JSON.stringify(turn.radio ?? turn.answer, (key, value: unknown) => {
    if (typeof value !== "string") return value;
    if (LINES.has(key)) lines += 1;
    // Names, those in a list too, are told in one line of who and what is here.
    if (LINES.has(key) || NAMES.has(key) || /^\d+$/u.test(key))
      bytes += Buffer.byteLength(value) + 8;
    return value;
  });
  // Cut between words, a piece is at least half full.
  const pieces = lines + Math.ceil((2 * bytes) / piece);
  return { least: 2 * lines, most: 4 * pieces + 16 };
}

// Suggest one warm local clip deadline before asking again. No command is queued.
export const mediaRetrySeconds = 5;

export async function mediaBill(
  response: Response,
  audio: boolean,
  clip: boolean,
  painting = false,
) {
  if (response.status === 503) return { spentMicrousd: 0, rejection: "busy" as const };
  if (response.status === 504)
    return { spentMicrousd: "unknown" as const, cause: "timeout" as const };
  if (audio && response.status === 422) return { spentMicrousd: 0, cause: "failed" as const };
  if (response.status === 402) {
    if (response.headers.get("x-media-failure") === "not-configured")
      return { spentMicrousd: 0, cause: "not-configured" as const };
    return { spentMicrousd: 0, rejection: "budget" as const };
  }
  if (!response.ok) throw new Error("Media command failed");
  // Same maximum frame as the local runner and container.
  const raw = await readCapped(response, 32 * 1024 * 1024);
  if (!raw) throw new Error("Incomplete command");
  const { frame, made } = audio && !clip ? splitSounds(raw) : { frame: raw, made: undefined };
  const {
    content,
    spentMicrousd,
    why,
    painted,
    reader,
    qualifiedReader,
    checkFailure,
    partialFailure,
    providerRefusal,
    calls,
  } = unpack(frame, audio, clip);
  if (why === "busy") return { made, spentMicrousd, calls, rejection: "busy" as const };
  const qualification = { reader, qualifiedReader, checkFailure, providerRefusal, calls };
  if (painting && (!painted || !content || why)) {
    if (!providerRefusal && why === "budget" && spentMicrousd === 0)
      return { ...qualification, spentMicrousd, rejection: "budget" as const };

    return {
      spentMicrousd,
      ...qualification,
      cause: makingCause(providerRefusal ?? checkFailure ?? why),
      ...((!why || hasDrawing(why) || providerRefusal) &&
        content &&
        !painted && { drawing: frame }),
    };
  }
  const cause = providerRefusal ?? why ?? partialFailure;
  return {
    made,
    ...qualification,
    spentMicrousd,
    ...(cause && { cause: makingCause(cause) }),
    ...(content && !why && { frame }),
  };
}
// One command frame budget per private host. The caller gates both sides of every hit.
export function freeFrames() {
  const frames = new Map<string, ArrayBuffer>();
  let size = 0;
  return async (request: Request, make: () => Promise<Response>): Promise<Response> => {
    const key = request.headers.get("x-view");
    if (!key) return make();
    const hit = frames.get(key);
    if (hit) return new Response(hit);
    const response = await make();
    if (!response.ok) return response;
    const audio = new URL(request.url).pathname === "/sound";
    const bytes = await response.arrayBuffer();
    const bill = await mediaBill(new Response(bytes), audio, audio);
    if ("frame" in bill && bill.frame && !frames.has(key)) {
      while (size + bytes.byteLength > 32 * 1024 * 1024 && frames.size) {
        const oldest = frames.keys().next().value!;
        size -= frames.get(oldest)!.byteLength;
        frames.delete(oldest);
      }
      frames.set(key, bytes);
      size += bytes.byteLength;
    }
    return new Response(bytes);
  };
}

const hasDrawing = (why: unknown) =>
  why === "overflow" || why === "mismatch" || why === "cant-tell";
const paintingPending = "The world is still painting this scene. Look again to see it.";
const foregroundMs = 2000;
// Reserve 100 ms for the slot reply, measured from the original turn.
const remaining = (started: number) => Math.max(0, foregroundMs - 100 - (now() - started));
// Recollection boards have no turn handle.
const freeCommandMs = 10_000;
// Match the factory wire value. In-process answers can include absent fields set to undefined.
const pictureAnswer = (value: object) => decodeAnswer(JSON.parse(JSON.stringify(value)));

/** Author artwork is independent of shelf privacy. Never accept a link or a holder from the manifest. */
export async function shippedPainting(
  factory: WorldMedia,
  scope: RuntimeScope,
  answer: object,
  grant: Turn["grant"],
) {
  const { shipped, pictureLookDigest } = factory.settings;
  const assets = factory.assets;
  if (!shipped || !pictureLookDigest || !assets || !gate("painting", await grant()).allowed) return;
  const view = pictureAnswer(answer);
  const scene = paintingScene(view, factory.settings, "shipped");
  if (!scene) return;
  const key = await paintingKey(scene, pictureLookDigest, shipped.painter);
  async function checked(digest: string, suffix = "") {
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("Invalid scene digest");
    const file = await assets?.get(`scenes/${digest}${suffix}`);
    if (!file) return;
    const bytes = await file.arrayBuffer();
    if (Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex") !== digest)
      throw new Error("Wrong shipped scene digest");
    return new Uint8Array(bytes);
  }
  const manifestBytes = await checked(shipped.digest, ".json");
  if (!manifestBytes) return;
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  const entry = manifest[key];
  if (!entry) return;
  const bytes = await checked(entry.sha256);
  if (!bytes) {
    await factory.store(scope).shipped("painting", null);
    return;
  }
  const blocks = blocksFor({ ...entry, painted: true }, bytes, false, false, true);
  if (!blocks || !gate("painting", await grant()).allowed)
    return [notice("Painting", "unavailable")];
  await factory.store(scope).shipped("painting", entry.spentMicrousd);
  return [...blocks, bandDescription(bandText(view, undefined, undefined, factory.settings.facts))];
}

async function render(
  factory: WorldMedia,
  turn: Turn,
  form: Form,
  controller: AbortController,
  painted?: () => void,
  collectedFailure?: () => void,
  onCloseUp?: () => void,
) {
  const { signal } = controller;
  const missing = (reason: Parameters<typeof notice>[1] = "unavailable", sentence?: string) => [
    notice(labels[form], reason, sentence),
  ];
  const entitlement = gate(turn.memory ? "sound" : form, await turn.grant());
  if (!entitlement.allowed)
    return missing(entitlement.reason === "budget_spent" ? "depleted" : entitlement.reason);
  const { scope, holder, automatic, presents } = turn;
  // Living looks keep hearing in the listener's radio record, including keyed replays.
  const listener = form === "sound" ? message(message(turn.radio)?.world) : undefined;
  const withoutHearing = listener?.withoutHearing === true;
  const answer = listener
    ? { ...turn.answer, heard: withoutHearing ? [] : (listener.heard ?? []) }
    : turn.answer;
  const { look, set, files, paid } = factory.settings;
  if (factory.settings.shippedOnly) return missing("not-configured");
  if (form === "radio" && (!look || !("radio" in look))) return missing("off");
  if (form === "sound" && (!look || !("sounds" in look))) return missing("off");
  const audio = form === "sound" || form === "radio";
  const busy = () =>
    missing(
      "busy",
      audio
        ? `The world is busy. Try again in ${mediaRetrySeconds} seconds.`
        : "The world is busy.",
    );
  const free = form === "pictures" || form === "sound";
  const show = presents === "both" || presents === (audio ? "sound" : "pictures");
  if (!free && !show && !turn.clip) return missing("client_cannot");
  if (form === "painting" && "light" in answer && answer.light === "dark") return missing("dark");
  const page = form === "strip" ? await turn.story() : undefined;
  const moments = page && "moments" in page ? page.moments : page;
  const sourceEvents =
    form === "radio"
      ? turn.sourceEvents
      : page && "sourceEvents" in page
        ? page.sourceEvents
        : undefined;
  if (form === "strip" && (!moments || moments.length < 3)) return missing("short");
  const spoken =
    form === "radio" && !turn.memory && !turn.board
      ? (turn.radio ?? { answer, before: turn.before })
      : undefined;
  const named = spoken ? namedIn(spoken, (await turn.players?.()) ?? []) : [];
  const visitors = moments ? ((await turn.players?.()) ?? []) : [];
  const verb = audio ? "sound" : free ? "draw" : "paint";
  const view = form === "painting" ? pictureAnswer(answer) : undefined;
  const subject =
    view &&
    paintingSubject(view, factory.settings, [
      ...(turn.focus ?? []),
      ...(turn.lastAct ? actSubjects(turn.lastAct) : []),
    ]);
  const part = subject?.part;
  if (part) onCloseUp?.();
  const privacy = paintingPrivacy(turn.shelfPrivacy, part);
  const sources = new Set(privacy.things);
  const input = `${JSON.stringify(
    {
      look,
      files,
      ...(audio && { set }),
      ...(withoutHearing && { withoutHearing }),
      digest: factory.settings.digest,
      ...(audio ? { kind: free ? "clip" : "play" } : { format: "png" }),
      ...(turn.board ??
        (turn.memory
          ? { kind: "memory", memory: turn.memory }
          : moments
            ? {
                chain: {
                  world: scope.worldId,
                  visitor: holder,
                  moments: lettered(moments, visitors),
                  visitors,
                },
              }
            : form === "radio" && turn.radio
              ? turn.radio
              : {
                  answer: part ?? answer,
                  ...(subject?.closeUp && { closeUp: subject.closeUp }),
                  ...(!audio && !part && { before: turn.before }),
                  // Others share a painting, so what is new to this player stays out of it.
                  ...(form === "pictures" && { seen: turn.seen }),
                })),
      ...(named.length > 0 && { visitors: named }),
      ...(audio && turn.door && { door: true }),
      ...((form === "painting" || form === "pictures") && !turn.board && { living: true }),
      ...(!free && paid && { making: paid.making, limitMicrousd: paid.limitMicrousd }),
    },
    free
      ? undefined
      : (key, value: unknown) => {
          // Replays and strip panels may predate the current view. A game play
          // names its upload directly, while a view uses the placed object's ID.
          if (typeof value === "string") {
            if (key === "mediaId") sources.add(broughtObjectId(value));
            else if (/^brought\.[a-f0-9]{32}$/u.test(value)) sources.add(value);
          }
          return value;
        },
  )}\n`;
  let failure: MakingCause | undefined;
  async function run(qualifiedReader?: string, recordings?: Recordings, limitCalls?: number) {
    if (free && signal.aborted) return { spentMicrousd: 0 };
    let view: string | undefined;
    if (free) {
      // Use the same projection as the renderer. A turn number alone changes neither form.
      const identity =
        turn.board || turn.memory
          ? input
          : [
              factory.settings.digest,
              audio && turn.door === true,
              audio && [withoutHearing, message(answer)?.heard],
              buildView(
                pictureAnswer(answer),
                !audio && turn.before ? pictureAnswer(turn.before) : undefined,
                audio ? undefined : turn.seen,
                audio ? undefined : factory.settings.facts,
              ),
            ];
      const key = JSON.stringify([
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        holder,
        verb,
        identity,
      ]);
      view = Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
      ).toString("hex");
    }
    const response = await sendWithSounds(
      admittedInput(input, qualifiedReader, limitCalls),
      recordings,
      (body) =>
        factory.service.fetch(`https://factory/${verb}`, {
          method: "POST",
          body,
          ...(free && { signal }),
          ...(view && {
            headers: { "x-view": view, ...(factory.warm && { "x-slot": playerSlot(holder) }) },
          }),
        }),
    );
    return mediaBill(response, audio, form === "sound", form === "painting");
  }
  let frame: Uint8Array | undefined;
  const allowed = async () =>
    !signal.aborted && gate(turn.memory ? "sound" : form, await turn.grant()).allowed;
  if (free) {
    const bill = await run();
    if ("rejection" in bill && bill.rejection)
      return bill.rejection === "busy" ? busy() : missing("depleted");
    failure = "cause" in bill ? bill.cause : undefined;
    frame = "frame" in bill ? bill.frame : undefined;
    if (frame && !(await allowed())) return missing();
  } else {
    if (!paid || (!audio && !paints(factory.settings))) return missing("not-configured");
    const scene = subject?.scene;
    if (form === "painting" && (!scene || automatic)) return missing();
    const things = [...sources];
    const personal =
      things.length > 0 ||
      privacy.personal ||
      !!scene?.people.some((person) => person.kind === "visitor");
    const model = "painter" in paid.making ? (paid.making.painter as { model: string }).model : "";
    const readerModel =
      (paid.making as { reader?: { model?: string } }).reader?.model ?? DEFAULT_READER;
    const moment = scene
      ? await paintingKey(
          scene,
          factory.settings.pictureLookDigest ?? "",
          model,
          undefined,
          personal ? { worldId: scope.worldId, holder } : undefined,
        )
      : (turn.clip ??
        Buffer.from(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              JSON.stringify([scope.timelineId, scope.spaceId, form, input]),
            ),
          ),
        ).toString("hex"));
    const soundModel = audio && (paid.making as { sound?: { model: string } }).sound?.model;
    const request: PaidJob["request"] = {
      holder,
      ...(soundModel && { soundModel }),
      ...(scene ? { shelf: { ...privacy, things, personal, scene, readerModel } } : { things }),
      ...(sourceEvents && { sourceEvents }),
      // A radio collection id must never collect a hearing under the voice grant.
      moment: turn.memory ? `memory:${moment}` : moment,
      medium: audio ? "sound" : "picture",
      limitMicrousd: paid.limitMicrousd,
      calls: jobCalls(turn, 1, audio, paid.making),
      automatic,
      collect: !!turn.clip,
    };
    const pending = () => {
      if (form === "radio" && !turn.memory && !signal.aborted) turn.pending?.(moment);
    };
    let result: Outcome;
    if (factory.dispatch) {
      if (!(await allowed())) return missing();
      if (!turn.clip) pending();
      ({ result } = await factory.dispatch({ scope, request, input }));
      if ("frame" in result && !(await allowed())) return missing();
    } else {
      result = await factory.store(scope)(
        { ...request, allowed },
        async (_, qualifiedReader, recordings, limitCalls) => {
          pending();
          return run(qualifiedReader, recordings, limitCalls);
        },
      );
    }
    if (result.status === "busy") return busy();
    if (result.status === "paused") {
      if (scene) collectedFailure?.();
      return missing();
    }
    if (result.status === "withheld") return missing(playerReason(admissionCause(result.cause)));
    if (result.status === "failed") {
      const reason = playerReason(result.cause);
      const message = missing(
        reason,
        reason === "check-failed" && form === "painting"
          ? "The world couldn't verify the result."
          : undefined,
      );
      if (!scene) return message;
      if (!(await allowed())) return missing();
      // The factory can finish long after the caller got the pending response.
      if (result.attempt && !(await factory.store(scope).tellFailure(result.attempt, holder)))
        return missing();
      if (!part && result.drawing && (await allowed()))
        return [...message, ...(unpack(result.drawing, false, false).content ?? [])];
      if (!result.attempt) collectedFailure?.();
      return message;
    }
    if (result.status === "spent") return missing("depleted");
    if (result.status === "superseded") return missing("superseded");
    if (result.status === "pending") {
      if (scene) return [text(paintingPending)];
      if (turn.clip) turn.pending?.(moment);
      return missing("pending");
    }
    if (result.status === "attempted") return missing("unavailable");
    if ("frame" in result) frame = result.frame;
  }
  const result = frame ? unpack(frame, audio, form === "sound", form === "painting") : undefined;
  const content = result?.content;
  if (form === "painting" && result?.painted && content) painted?.();
  if (!content)
    return missing(playerReason(failure), failure === "timeout" && free ? discarded : undefined);
  if (form === "sound") await factory.store(scope).shipped("sound", 0);
  return show ? content : [...content.slice(0, 1), ...missing("client_cannot")];
}

/** Captions have already arrived. This separate request can wait for the bounded
 * factory command without cutting it off at the interactive turn deadline. */
export async function paintWhy(
  factory: WorldMedia,
  visitor: Pick<Turn, "scope" | "holder" | "grant">,
  moments: readonly object[],
) {
  const work = () =>
    render(
      factory,
      {
        ...visitor,
        answer: {},
        presents: "pictures",
        automatic: false,
        story: async () => moments,
      },
      "strip",
      new AbortController(),
    );
  const content = await factory.retain(work);
  const image = content.find((part) => part.type === "image");
  const words = content.find((part) => part.type === "text");
  const meta = words?._meta;
  return image && meta && "alt" in meta
    ? { madeBy: "ai", image, alt: meta.alt }
    : {
        reason: words?.text ?? "The strip is unavailable.",
        reasonCode: meta && "reason" in meta ? meta.reason : "unavailable",
      };
}

/** An optional band cannot delay or erase a verified painting. */
async function turnBand(factory: WorldMedia, turn: Turn, started: number) {
  const { answer } = turn;
  const { before, seen } = turn.bandHistory?.() ?? turn;
  const words = bandText(
    pictureAnswer(answer),
    before === undefined ? undefined : pictureAnswer(before),
    seen,
    factory.settings.facts,
  );
  const description = bandDescription(words);
  const { look, files, digest } = factory.settings;
  const signal = AbortSignal.timeout(remaining(started));
  async function draw() {
    const response = await factory.service.fetch("https://factory/draw", {
      method: "POST",
      signal,
      body: `${JSON.stringify({
        layout: "band",
        format: "png",
        answer,
        before,
        seen,
        look,
        files,
        digest,
      })}\n`,
    });
    if (!response.ok) return;
    const frame = await readCapped(response, 32 * 1024 * 1024);
    if (!frame) return;
    const result = unpack(frame, false, false);
    const image = result.content?.[1];
    if (!result.why && image?.type === "image" && image.mimeType === "image/png") return image;
    return undefined;
  }
  const image = await Promise.race([
    draw().catch(() => undefined),
    new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
  ]);
  if (!gate("painting", await turn.grant()).allowed) return;
  return image ? [description, image] : [description];
}

const drawn = (content: Awaited<ReturnType<typeof render>>) =>
  content.some((part) => part.type === "text" && !!part._meta && "alt" in part._meta);

type FreeForm = "pictures" | "sound";
type TurnPart = { form: FreeForm; content: MediaContent; comparison?: TurnLook };
export type FreeJob = {
  settings: WorldMediaSettings;
  turn: Pick<
    Turn,
    | "scope"
    | "holder"
    | "answer"
    | "before"
    | "seen"
    | "door"
    | "radio"
    | "drawingFallback"
    | "shelfPrivacy"
    | "comparison"
  >;
  clip: string;
  wait: number;
  forms: FreeForm[];
  grant: Grant;
};
export type FreeResult = { parts: TurnPart[]; clip?: string };

function pendingTurn(clip: string) {
  return {
    clip,
    content: [
      text(
        `Your media is still being made, so call play_look with your token and clip "${clip}" to collect it.`,
      ),
    ],
  };
}

function present({ form, content }: TurnPart, presents: ClientPresents): MediaContent {
  if (presents === "both" || presents === form || !content.some((block) => block.type !== "text"))
    return content;
  return [...content.slice(0, 1), notice(labels[form], "client_cannot")];
}

// Only bridge the gap before the admission transaction is visible. PostgreSQL
// alone releases content. The slot and the local renderer each own their markers.
const admitting = new Set<string>();
function admissionKey({ scope, holder }: Pick<Turn, "scope" | "holder">, clip: string) {
  return JSON.stringify([scope.tenantId, scope.worldId, scope.timelineId, holder, clip]);
}
export function admittingTurn(key: string) {
  return admitting.has(key);
}

async function collectTurn(factory: WorldMedia, turn: Turn, clip: string) {
  const { scope, holder } = turn;
  const key = admissionKey(turn, clip);
  if (!factory.dispatchTurn && admittingTurn(key)) return pendingTurn(clip);
  const read = () => factory.store(scope).collectTurn(scope.timelineId, holder, clip);
  let saved = await read();
  if (saved === undefined && factory.dispatchTurn) {
    const status = await factory.service
      .fetch("https://factory/admitting", {
        method: "POST",
        headers: { "x-slot": playerSlot(holder) },
        body: key,
      })
      .catch(() => undefined);
    if (status?.ok) return pendingTurn(clip);
    // Admission can commit between the first read and the slot reply.
    if (status?.status === 404) saved = await read();
  }
  if (saved === undefined) return { content: [notice("Media", "unavailable")] };
  if (saved === null) return pendingTurn(clip);
  const grant = await turn.grant();
  const parts = JSON.parse(saved) as TurnPart[];
  const picture = parts.find((part) => part.form === "pictures");
  if (picture?.comparison && drawn(picture.content) && gate("pictures", grant).allowed)
    await turn.collected?.(picture.comparison);
  return {
    content: parts.flatMap((part) =>
      gate(part.form, grant).allowed
        ? present(part, turn.presents)
        : [notice(labels[part.form], "not_granted")],
    ),
  };
}

async function freeTurn(factory: WorldMedia, turn: Turn, forms: FreeForm[]) {
  const started = turn.started ?? now();
  const clip = "turn-" + crypto.randomUUID().replaceAll("-", "");
  let result: FreeResult;
  if (factory.dispatchTurn) {
    // The object owns the commands and final write even after the HTTP worker exits.
    const { scope, holder, answer, before, seen, door, shelfPrivacy, comparison } = turn;
    const job = {
      turn: {
        scope,
        holder,
        answer,
        ...(before && { before }),
        ...(seen && { seen }),
        ...(door && { door }),
        ...(forms.includes("sound") && turn.radio && { radio: turn.radio }),
        ...(turn.drawingFallback && { drawingFallback: true }),
        ...(shelfPrivacy && { shelfPrivacy }),
        ...(comparison && { comparison }),
      },
      settings: factory.settings,
      clip,
      forms,
      grant: await turn.grant(),
      wait: remaining(started),
    };
    const unavailable = {
      parts: forms.map((form) => ({ form, content: [notice(labels[form], "unavailable")] })),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    result = await Promise.race([
      factory.dispatchTurn(playerSlot(holder), job).catch(() => unavailable),
      new Promise<FreeResult>((resolve) => {
        timer = setTimeout(() => resolve({ parts: [], clip }), remaining(started) + 50);
      }),
    ]);
    clearTimeout(timer);
    if (result !== unavailable && result.parts.length) {
      // A lost reply must leave every part collectible, even a warm pair.
      factory.retain(async () => {
        await factory.service
          .fetch("https://factory/received", {
            method: "POST",
            headers: { "x-slot": playerSlot(holder) },
            body: clip,
          })
          .catch(() => undefined);
      });
    }
  } else result = await renderTurn(factory, turn, forms, remaining(started), clip);
  const grant = factory.dispatchTurn && result.parts.length ? await turn.grant() : undefined;
  const content = result.parts.flatMap((part) => {
    if (grant && !gate(part.form, grant).allowed) return [notice(labels[part.form], "not_granted")];
    if (part.form === "pictures" && drawn(part.content)) turn.pictured?.();
    return present(part, turn.presents);
  });
  return result.clip ? { clip, content: [...content, ...pendingTurn(clip).content] } : { content };
}

/** A single cutoff for both forms. Only the unfinished parts go on the player's shelf. */
export async function renderTurn(
  factory: WorldMedia,
  turn: Turn,
  forms: FreeForm[],
  wait: number,
  clip: string,
  receipt?: () => Promise<boolean>,
): Promise<FreeResult> {
  const key = admissionKey(turn, clip);
  admitting.add(key);
  const controller = new AbortController();
  // Container readiness, art installation and final frame allowances (media-container.ts).
  const limit = setTimeout(() => controller.abort(), 30_000 + 10_000 + 40_000);
  const ready = new Map<FreeForm, TurnPart>();
  const tasks: Promise<TurnPart>[] = forms.map((form) =>
    factory.retain(async () => {
      const failed = [notice(labels[form], "unavailable")];
      const content = await Promise.race([
        render(factory, { ...turn, presents: "both" }, form, controller).catch(() => failed),
        new Promise<typeof failed>((resolve) =>
          controller.signal.addEventListener("abort", () => resolve(failed)),
        ),
      ]);
      if (turn.drawingFallback && drawn(content)) {
        content.unshift({
          type: "text",
          text: "This world uses drawings instead of live paintings.",
          _meta: { reason: "not-configured" },
        });
      }
      const part = { form, content };
      ready.set(form, part);
      return part;
    }),
  );
  const complete = Promise.all(tasks).finally(() => clearTimeout(limit));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    complete,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, wait));
    }),
  ]);
  clearTimeout(timer);
  const parts: TurnPart[] = [];
  const late: Promise<TurnPart>[] = [];
  for (const [index, form] of forms.entries()) {
    const part = ready.get(form);
    if (!part) late.push(tasks[index]!);
    else parts.push(part);
  }
  if (!late.length && !receipt) {
    admitting.delete(key);
    return { parts };
  }
  factory.retain(async () => {
    try {
      const outstanding = parts.length && receipt && !(await receipt()) ? tasks : late;
      if (!outstanding.length) return;
      const { scope, holder } = turn;
      const store = factory.store(scope);
      const things = new Set(turn.shelfPrivacy?.things);
      JSON.stringify([turn.answer, turn.before], (key, value: unknown) => {
        if (typeof value === "string") {
          if (key === "mediaId") things.add(broughtObjectId(value));
          else if (/^brought\.[a-f0-9]{32}$/u.test(value)) things.add(value);
        }
        return value;
      });
      if (!(await store.beginTurn(scope.timelineId, holder, clip, [...things]))) return;
      admitting.delete(key);
      const completed = await Promise.all(outstanding);
      const picture = completed.find((part) => part.form === "pictures");
      if (picture && turn.comparison && drawn(picture.content))
        picture.comparison = turn.comparison;
      await store.finishTurn(scope.timelineId, holder, clip, JSON.stringify(completed));
    } finally {
      admitting.delete(key);
    }
  });
  return late.length ? { parts, clip } : { parts };
}

export async function worldTurn(
  factory: WorldMedia,
  turn: Turn,
  asked: Form | "both",
): Promise<{ content: MediaContent; clip?: string }> {
  if (turn.clip?.startsWith("turn-")) return collectTurn(factory, turn, turn.clip);
  if (
    (asked === "painting" || asked === "strip") &&
    !paints(factory.settings) &&
    !factory.settings.shippedOnly &&
    (turn.presents === "pictures" || turn.presents === "both")
  ) {
    return freeTurn(factory, { ...turn, drawingFallback: true }, ["pictures"]);
  }
  if (asked === "both") return freeTurn(factory, turn, ["pictures", "sound"]);
  if (!turn.board && (asked === "pictures" || asked === "sound"))
    return freeTurn(factory, turn, [asked]);
  return oneForm(factory, turn, asked);
}

async function oneForm(
  factory: WorldMedia,
  turn: Turn,
  form: Form,
): Promise<{ content: MediaContent; clip?: string }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const content = [];
    let clip: string | undefined;

    const free = form === "pictures" || form === "sound";
    const missing = [
      form === "painting"
        ? text(paintingPending)
        : notice(labels[form], "timeout", free ? discarded : undefined),
    ];
    // A recollection board has no turn handle. Paid jobs are collectible.
    const started = turn.started ?? now();
    timer = setTimeout(() => controller.abort(), free ? freeCommandMs : remaining(started));
    let painted = false;
    let drawFallback = false;
    let partial = false;
    const start = () =>
      render(
        factory,
        {
          ...turn,
          pending: (id) => {
            clip = id;
          },
        },
        form,
        controller,
        () => {
          painted = true;
        },
        () => {
          drawFallback = true;
        },
        () => {
          partial = true;
        },
      ).catch(() => [notice(labels[form], "unavailable")]);
    // Keep the bill and verified frame even when the response has already gone out.
    const running = free ? start() : factory.retain(start);
    const result = await Promise.race([
      running,
      new Promise<typeof missing>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(missing)),
      ),
    ]);
    clearTimeout(timer);
    if (clip && (controller.signal.aborted || turn.clip)) {
      content.push(
        text(
          `Radio play pending. Call play_look with this player's token and clip "${clip}", or collect it on the turn route.`,
        ),
      );
      return { content, clip };
    }
    if (partial || (drawFallback && !controller.signal.aborted)) {
      // Never store a failed command's turn-specific drawing on a shared row.
      const freeDraw = new AbortController();
      timer = setTimeout(() => freeDraw.abort(), remaining(started));
      const fallback = await Promise.race([
        render(factory, turn, "pictures", freeDraw).catch(() => []),
        new Promise<[]>((resolve) => freeDraw.signal.addEventListener("abort", () => resolve([]))),
      ]);
      if (!gate("painting", await turn.grant()).allowed)
        return { content: [notice("Painting", "unavailable")] };
      const verified = partial && painted && result.some((block) => block.type === "image");
      if (!verified) content.push(...result);
      if (fallback.some((block) => block.type === "image")) {
        if (!verified) turn.pictured?.();
        content.push(...fallback);
      }
      if (verified) {
        turn.pictured?.();
        content.push(
          ...result.map((block) =>
            block.type === "text"
              ? { ...block, text: `Close-up of part of the place. ${block.text}` }
              : block,
          ),
        );
      }
    } else if (painted && !controller.signal.aborted) {
      const band = await turnBand(factory, turn, started);
      if (!band) return { content: [notice("Painting", "unavailable")] };
      turn.pictured?.();
      content.push(...result, ...band);
    } else {
      if ((form === "pictures" || form === "painting") && drawn(result)) turn.pictured?.();
      content.push(...result);
    }
    return { content };
  } finally {
    clearTimeout(timer);
  }
}
