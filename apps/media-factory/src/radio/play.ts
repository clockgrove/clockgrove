// A turn as a radio play: the script spoken in the world's voices, every line heard back against its
// words, over the place's sound and the sounds the visitor hears from their directions. The factory only
// chooses what goes in; Assetgrove's library speaks, checks and mixes. The place's sound can also
// play alone.
import { createHash } from "node:crypto";
import type { MakingJobs, PassHolder } from "../making.js";
import type { Look, LookRadio } from "../picture/look.js";
import { MIXES_AT_ONCE } from "../picture/sounds.js";
import type { Mixer, MixLine, MixPart, PaintingShelf, SpokenLine } from "../ports.js";
import { atOnce } from "./at-once.js";
import { readMemory } from "./memory.js";
import { placedSound, type ScriptLine, scriptOf } from "./script.js";
import type { NoSound, SetSound, SoundSource } from "./set.js";
import { type SoundSet, silence, soundName } from "./set.js";
import { type HeardTurn, readTurn, type TurnBody } from "./turn.js";

/** The first words of every AI-made clip's answer and transcript. */
export const AI_LABEL = "Made by AI.";
/**
 * Decision: a usual turn's speech, checks and mix take well under a minute; one of over a hundred
 * lines takes the factory about that long by itself, and its models as long again. The words are
 * already with the player, so a long turn gets the time it needs.
 */
export const RADIO_DEADLINE_MS = 180_000;
/** Decision: a pause before the first line, after the longest sound of what happens first. */
export const LEAD_S = 0.3;
/** Decision: the place keeps sounding a second after the last line. */
export const TAIL_S = 1;
/** Decision: the place's sound alone plays ten seconds, as the return clip (#1948) does. */
export const AMBIENCE_S = 10;
/** Decision: a sound heard from another place is at twice the distance, 6 dB quieter. */
export const AWAY_M = 2;

/** `quiet`: the turn has no words to say and no sound of its own. */
export type Unsent = "off" | "budget" | "failed" | "check" | "timeout" | "quiet";

export type Played =
  | {
      readonly sent: true;
      readonly madeBy: "ai";
      readonly label: typeof AI_LABEL;
      /** The IPTC digital source type of the mix. */
      readonly source: string;
      readonly type: string;
      readonly audio: string;
      readonly transcript: readonly MixLine[];
      readonly words: readonly string[];
    }
  | { readonly sent: false; readonly why: Unsent; readonly words: readonly string[] };

export type Ambience =
  | {
      readonly silent: false;
      readonly madeBy?: "ai";
      readonly type: string;
      readonly audio: string;
      readonly transcript: readonly MixLine[];
    }
  /** `budget`: a sound the set lacks could not be made, the owner's budget being spent. */
  | { readonly silent: true; readonly why?: "budget" };

export interface Radio {
  memory(body: unknown, signal: AbortSignal): Promise<Ambience | "invalid">;
  play(
    holder: PassHolder,
    body: TurnBody,
    signal: AbortSignal,
  ): Promise<Played | "invalid" | "nothing">;
  ambience(body: TurnBody, signal: AbortSignal): Promise<Ambience | "invalid" | "nothing">;
}

export interface RadioDeps {
  readonly factory: Pick<
    MakingJobs,
    "speak" | "reread" | "checkLine" | "makers" | "maxSpeechBytes"
  >;
  readonly look: Look & { readonly radio: LookRadio };
  readonly mixer: Mixer;
  readonly sounds: SoundSource;
  /** Plays kept for their moments, as `radio/<moment>`. */
  readonly shelf: PaintingShelf;
  readonly deadlineMs?: number;
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
/** A free lookup for a shelf too large to send. Speech splitting changes timing only. */
export function wantedRecordings(
  body: TurnBody & { kind?: unknown; memory?: unknown },
  radio: LookRadio,
  set: SoundSet,
) {
  function requested() {
    if (body.kind === "memory") return readMemory(body.memory)?.wants ?? [];
    const turn = readTurn(body);
    if (typeof turn === "string") return [];
    if (body.kind === "ambience")
      return wantsOf(turn, radio, []).filter(({ role }) => role === "bed");
    const script = scriptOf(turn, radio, undefined);
    return script === "budget" ? [] : wantsOf(turn, radio, script);
  }
  return [
    ...new Set(
      requested()
        .filter(({ key }) => !set.has(key) && key !== "footsteps.dark")
        .map(({ key, kind }) => soundName(key, kind)),
    ),
  ];
}

const keyWords = (key: string) => key.replaceAll(/[._:-]+/g, " ").trim();

/** One sound the scene wants, and where it plays, by the script's lines. `until` absent: to the end. */
interface Want extends Pick<MixPart, "pan" | "direction"> {
  readonly key: string;
  readonly kind: "sound-effect" | "ambience";
  readonly prompt: string;
  readonly name: string;
  readonly role: "bed" | "effect";
  readonly standing?: true;
  readonly from: number | { readonly line: number };
  readonly until?: number | { readonly line: number };
  readonly distanceM?: number;
}

/** A line of the script that tells a standing sound stopping or starting. */
interface SoundChange {
  readonly line: number;
  readonly sound: string;
  readonly exit?: string;
  readonly distanceM?: number;
  readonly started: boolean;
}

/** A time a sound is heard: from a line, or the play's start, until a line, or its end. */
interface Span {
  readonly from?: number;
  readonly until?: number;
}

/**
 * When a sound is heard, from how many of it are heard now and the changes in order. Read back from
 * now, there was one more before a stop and one fewer before a start. `agrees` is false when that
 * makes fewer than none: something moved between the changes, or went out of reach after them.
 */
function spansOf(now: number, changes: readonly SoundChange[]): { spans: Span[]; agrees: boolean } {
  const after = [now];
  for (const { started } of changes.toReversed())
    after.unshift((after[0] as number) + (started ? -1 : 1));
  const missing = Math.max(0, -Math.min(...after));
  const spans: Span[] = [];
  let open: Span | undefined = (after[0] as number) + missing > 0 ? {} : undefined;
  changes.forEach(({ line }, index) => {
    const heard = (after[index + 1] as number) + missing > 0;
    if (heard) open ??= { from: line };
    else if (open !== undefined) {
      spans.push({ ...open, until: line });
      open = undefined;
    }
  });
  // One no longer heard, with no line telling when it went, is left out from its last start on.
  if (open !== undefined && now > 0) spans.push(open);
  return { spans, agrees: missing === 0 };
}

/**
 * Every standing sound of the turn, each from its own direction, and when it is heard. Two sources
 * described alike are told apart by the exit they come through. Where the changes of one direction
 * don't add up, the visitor or the source moved between them, and the sound is followed as one,
 * from where it was last heard.
 */
function standingOf(turn: HeardTurn, script: readonly ScriptLine[]) {
  const changes = script.flatMap(({ change }, line): SoundChange[] =>
    change === undefined ? [] : [{ ...change, line, started: change.kind === "sound-returned" }],
  );
  const standing: { sound: string; text: string; exit?: string; distanceM?: number; span: Span }[] =
    [];
  for (const sound of new Set([...turn.heard, ...changes].map((entry) => entry.sound))) {
    const heard = turn.heard.filter((entry) => entry.sound === sound);
    const told = changes.filter((entry) => entry.sound === sound);
    const exits = [...new Set([...heard, ...told].map(({ exit }) => exit))];
    let ways = exits.map((exit) => ({
      exit,
      ...spansOf(
        heard.filter((entry) => entry.exit === exit).length,
        told.filter((entry) => entry.exit === exit),
      ),
    }));
    if (ways.length > 1 && ways.some(({ agrees }) => !agrees))
      ways = [{ exit: (heard[0] ?? told.at(-1))?.exit, ...spansOf(heard.length, told) }];
    for (const { exit, spans } of ways) {
      const matches = (entry: { sound: string; exit?: string }) =>
        entry.sound === sound && entry.exit === exit;
      const current = turn.heard.find(matches);
      const earlier = turn.earlier.find(matches);
      // Keep the listener's own phrase. A change can arrive without either adjoining look.
      const words = current?.text ?? earlier?.text ?? sound;
      for (const span of spans) {
        const atChange = told.find(
          (entry) => entry.line === (span.until ?? span.from) && matches(entry),
        );
        const distanceM =
          span.until === undefined && current
            ? current.distanceM
            : (atChange?.distanceM ?? earlier?.distanceM);
        standing.push({
          sound,
          text: words,
          span,
          ...(distanceM === undefined ? {} : { distanceM }),
          ...(exit === undefined ? {} : { exit }),
        });
      }
    }
  }
  return standing;
}

/**
 * The sounds of a place and turn: the place's own sound, each standing sound while it is heard, and,
 * when the turn has them, footsteps on arriving, a door that opened or shut, and each thing dropped.
 */
export function wantsOf(turn: HeardTurn, radio: LookRadio, script: readonly ScriptLine[]): Want[] {
  if (turn.withoutHearing) return [];
  const place = turn.dark ? undefined : radio.places.get(turn.place);
  const wants: Want[] = [];
  if (place?.ambience !== undefined)
    wants.push({
      key: place.ambience,
      kind: "ambience",
      prompt: `${keyWords(place.ambience)}, the sound of ${turn.place}`,
      name: `${turn.place}: ${keyWords(place.ambience)}.`,
      role: "bed",
      from: 0,
    });
  for (const { sound, text, exit, distanceM, span } of standingOf(turn, script))
    wants.push({
      key: radio.sounds.get(sound) ?? `heard:${sound}`,
      kind: "ambience",
      prompt: sound,
      standing: true,
      ...placedSound(sound, text, exit),
      ...(exit === undefined ? {} : { distanceM: AWAY_M }),
      ...(distanceM === undefined ? {} : { distanceM }),
      role: "bed",
      from: span.from === undefined ? 0 : { line: span.from },
      ...(span.until === undefined ? {} : { until: { line: span.until } }),
    });
  // Put each listener effect at its caption, even if several arrived together.
  for (const [line, { doorSound }] of script.entries()) {
    if (!doorSound) continue;
    const effect =
      doorSound.target === undefined
        ? doorSound.effect
        : radio.acts.get(doorSound.kind)?.get(doorSound.target);
    if (effect === null) continue;
    wants.push({
      key: effect ?? "door",
      kind: "sound-effect",
      prompt: effect === undefined ? "a door" : keyWords(effect),
      name: effect === undefined ? "A door." : `${keyWords(effect)}.`,
      role: "effect",
      from: { line },
    });
  }
  const floor = turn.dark && turn.placeId ? radio.places.get(turn.placeId)?.floor : place?.floor;
  for (const action of [...(turn.completed ?? []), turn]) {
    const act = action.performed;
    const effect =
      act?.kind === "move"
        ? radio.ways.get(act.target)
        : act && radio.acts.get(act.kind)?.get(act.target);
    if (effect !== undefined && effect !== null) {
      wants.push({
        key: effect,
        kind: "sound-effect",
        prompt: keyWords(effect),
        name: act?.kind === "move" ? "Movement." : `${keyWords(effect)}.`,
        role: "effect",
        from: 0,
      });
    } else if (action.moved && effect === undefined) {
      const surface = turn.fromDark ? undefined : place?.floor;
      const key =
        turn.dark || turn.fromDark
          ? "footsteps.dark"
          : surface === undefined
            ? "footsteps"
            : `footsteps.${surface}`;
      wants.push({
        key,
        kind: "sound-effect",
        prompt: `footsteps${surface === undefined ? "" : ` on ${surface}`}`,
        name: "Footsteps.",
        role: "effect",
        from: 0,
      });
    }
    if (action.door && effect === undefined)
      wants.push({
        key: "door",
        kind: "sound-effect",
        prompt: "a door",
        name: "A door.",
        role: "effect",
        from: 0,
      });
    if (floor !== undefined) {
      for (const thing of action.dropped) {
        if (act?.kind === "drop" && act.target === thing.id && effect !== undefined) continue;
        const material = radio.things.get(thing.id);
        if (material === undefined) continue;
        wants.push({
          key: `drop.${material}.${floor}`,
          kind: "sound-effect",
          prompt: `something made of ${keyWords(material)} dropped on a ${keyWords(floor)} floor`,
          name: `${thing.name} falls on the ${keyWords(floor)} floor.`,
          role: "effect",
          from: 0,
        });
      }
    }
  }
  return wants;
}

/** A sound the scene has, and how long it plays. */
interface Had {
  readonly want: Want;
  readonly sound: SetSound;
  readonly seconds: number;
}

/** The parts of a scene: speech at its offsets, each bed repeated over its time and cut to end. */
async function scene(
  mixer: Mixer,
  had: readonly Had[],
  spoken: readonly SpokenLine[],
  timing: { readonly lead: number; readonly end: number },
  signal: AbortSignal,
): Promise<{ parts: MixPart[]; files: Map<string, Uint8Array> }> {
  const { lead, end } = timing;
  const at = (point: number | { readonly line: number }) =>
    typeof point === "number" ? point : lead + (spoken[point.line]?.offset ?? 0);
  const parts: MixPart[] = [];
  const files = new Map<string, Uint8Array>();
  spoken.forEach((line, index) => {
    const id = `line-${index + 1}`;
    files.set(id, line.bytes);
    parts.push({
      id,
      file: id,
      role: "speech",
      start: lead + line.offset,
      speaker: line.speaker,
      words: line.words,
    });
  });
  for (const [index, { want, sound, seconds }] of had.entries()) {
    const id = `${want.role}-${index + 1}`;
    const placed = {
      role: want.role,
      name: want.name,
      ...(want.pan === undefined ? {} : { pan: want.pan }),
      ...(want.direction === undefined ? {} : { direction: want.direction }),
      ...(want.distanceM === undefined ? {} : { distanceM: want.distanceM }),
    };
    files.set(id, sound.bytes);
    const from = at(want.from);
    if (want.role === "effect") {
      parts.push({ id, file: id, start: from, ...placed });
      continue;
    }
    const until = want.until === undefined ? end : at(want.until);
    for (let start = from, piece = 1; start < until && seconds > 0; start += seconds, piece++) {
      const left = until - start;
      const file = left < seconds ? `${id}-cut` : id;
      if (left < seconds) files.set(file, await mixer.cut(sound.bytes, left, { signal }));
      parts.push({ id: piece === 1 ? id : `${id}-${piece}`, file, start, ...placed });
    }
  }
  return { parts, files };
}

/** One transcript entry per sound: the pieces a sound is repeated in are one span. */
function merged(transcript: readonly MixLine[]): MixLine[] {
  const spans = new Map<string, MixLine>();
  for (const line of transcript) {
    const id = line.id.split("-").slice(0, 2).join("-");
    const span = spans.get(id);
    spans.set(
      id,
      span === undefined
        ? { ...line, id }
        : { ...span, start: Math.min(span.start, line.start), end: Math.max(span.end, line.end) },
    );
  }
  return [...spans.values()];
}

export function createRadio(deps: RadioDeps): Radio {
  const { factory, look, mixer, sounds, shelf } = deps;
  const radio = look.radio;
  const deadlineMs = deps.deadlineMs ?? RADIO_DEADLINE_MS;
  const lookDigest = sha256(
    JSON.stringify([
      radio.narrator,
      radio.inhabitant,
      radio.visitor,
      ...[radio.voices, radio.places, radio.things, radio.sounds].map((map) => [...map]),
    ]),
  );

  // Reserve before buying speech or sounds. Each play uses at most one worker at a time.
  // Allow one more batch to wait without retaining an unbounded number of turns.
  let available = MIXES_AT_ONCE;
  const waiting = new Set<() => void>();
  function release() {
    const next = waiting.values().next().value;
    if (next) next();
    else available++;
  }

  async function reserve(signal: AbortSignal) {
    if (signal.aborted) return;
    if (available > 0) available--;
    else {
      if (waiting.size >= MIXES_AT_ONCE) return;
      const slot = Promise.withResolvers<boolean>();
      const cancel = () => {
        waiting.delete(grant);
        slot.resolve(false);
      };
      const grant = () => {
        waiting.delete(grant);
        signal.removeEventListener("abort", cancel);
        slot.resolve(true);
      };
      waiting.add(grant);
      signal.addEventListener("abort", cancel, { once: true });
      if (!(await slot.promise)) return;
    }
    return { [Symbol.dispose]: release };
  }

  /** Every wanted sound that can be had; `budget` stops the whole play. */
  async function have(wants: readonly Want[], signal: AbortSignal) {
    const had: Had[] = [];
    let made = false;
    // A sound heard twice, or from two sides, is asked for once.
    const asked = new Map<string, { sound: SetSound; seconds: number } | NoSound>();
    for (const want of wants) {
      const name = JSON.stringify([want.key, want.kind]);
      let found = asked.get(name);
      if (found === undefined) {
        const sound = await sounds.sound(want.key, want, signal);
        found =
          typeof sound === "string"
            ? sound
            : { sound, seconds: await mixer.seconds(sound.bytes, { signal }) };
        asked.set(name, found);
      }
      if (found === "budget") return "budget" as const;
      // A sound that can't be made is left out: the clip then lacks a sound, never says more.
      if (typeof found === "string") continue;
      made ||= found.sound.made === true;
      had.push({ want, ...found });
    }
    return { had, made };
  }

  return {
    async play(holder, body, signal) {
      const turn = readTurn(body);
      if (typeof turn === "string") return turn;
      const words = turn.lines.map(({ text }) => text).filter((text) => text.trim() !== "");
      const unsent = (why: Unsent): Played => ({ sent: false, why, words });
      const script = scriptOf(turn, radio, factory.maxSpeechBytes);
      if (script === "budget") return unsent("budget");
      const wants = wantsOf(turn, radio, script);
      if (
        script.length === 0 &&
        turn.heard.length === 0 &&
        !wants.some(({ role }) => role === "effect")
      )
        return unsent("quiet");
      const moment = sha256(
        JSON.stringify([holder.world, holder.holder, turn.moment, script, wants, lookDigest]),
      );
      const stored = await shelf.read(moment).catch(() => undefined);
      if (stored !== undefined) return JSON.parse(new TextDecoder().decode(stored.bytes)) as Played;
      if (factory.makers()?.speaks !== true) return unsent("off");
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      const failed = (error: string): Played =>
        unsent(
          error === "off" || error === "budget"
            ? error
            : deadline.aborted && !signal.aborted
              ? "timeout"
              : "failed",
        );
      using slot = await reserve(deadline);
      if (!slot || deadline.aborted) return failed("failed");
      // The sounds come first: one a budget can't make stops the play before any speech is paid for,
      // and one it makes is kept in the set.
      let sounds: Awaited<ReturnType<typeof have>>;
      try {
        sounds = await have(wants, deadline);
      } catch {
        return failed("failed");
      }
      if (sounds === "budget") return unsent("budget");
      const { had } = sounds;
      if (!script.length && turn.heard.length && !had.some(({ want }) => want.standing))
        return failed("failed");
      const speech = script.map(({ shown: _, ...line }) => line);
      // Release each line's unused reservation before starting another in the same slot.
      const readings = await atOnce(
        speech,
        (line) => factory.speak([line], { signal: deadline }),
        (reading) => !reading.ok || reading.value.length !== 1,
      );
      const spoken: SpokenLine[] = [];
      for (const reading of readings) {
        if (!reading.ok) return failed(reading.error);
        if (reading.value.length !== 1 || !reading.value[0]) return failed("output");
        spoken.push(reading.value[0]);
      }
      // A line heard back as other words, or not clearly, is never sent.
      const checks = await atOnce(
        spoken,
        (line) => factory.checkLine(line, { signal: deadline }),
        (check) => !check.ok,
      );
      // The lines are checked at once: a spent budget is told whichever line's check ended first.
      if (checks.some((check) => !check.ok && check.error === "budget")) return unsent("budget");
      for (const check of checks) if (!check.ok) return failed(check.error);

      // #3228 gives each refused line one more reading. Rebuild gapless offsets in script
      // order so a replacement moves later speech, sound changes and the end of the bed.
      const accepted: SpokenLine[] = [];
      let offset = 0;
      for (const [index, original] of spoken.entries()) {
        const check = checks[index];
        const line = speech[index];
        if (!line || !check?.ok) return failed("output");
        let reading = original;
        if (check.value !== "pass") {
          const retry = await factory.reread(line, { signal: deadline });
          if (!retry.ok) return failed(retry.error);
          if (!retry.value) return unsent("check");
          reading = retry.value;
        }
        accepted.push({ ...reading, ...script[index]?.shown, offset });
        offset += reading.durationS;
      }
      try {
        // What happens first (footsteps, a door, a drop) sounds before the first line tells of it.
        const effects = had.filter(({ want }) => want.role === "effect");
        const lead = Math.max(0, ...effects.map(({ seconds }) => seconds)) + LEAD_S;
        const end = lead + offset + TAIL_S;
        const { parts, files } = await scene(mixer, had, accepted, { lead, end }, deadline);
        const mixed = await mixer.mix(parts, files, { signal: deadline });
        const played: Played = {
          sent: true,
          madeBy: "ai",
          label: AI_LABEL,
          source: mixed.source,
          type: mixed.mediaType,
          audio: Buffer.from(mixed.bytes).toString("base64"),
          transcript: [
            { id: "label", start: 0, end: 0, name: AI_LABEL },
            ...merged(mixed.transcript),
          ],
          words,
        };
        await shelf
          .put(moment, {
            bytes: new TextEncoder().encode(JSON.stringify(played)),
            mediaType: "application/json",
          })
          .catch(() => undefined);
        return played;
      } catch {
        return unsent(deadline.aborted && !signal.aborted ? "timeout" : "failed");
      }
    },

    async memory(body, signal) {
      const account = readMemory(body);
      if (!account) return "invalid";
      const { wants, end } = account;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      using slot = await reserve(deadline);
      if (!slot || deadline.aborted) return { silent: true };
      try {
        // Only the fixed set of effects is kept. Witness names and timings are caller supplied.
        const found = await have(wants, deadline);
        if (found === "budget") return { silent: true, why: "budget" };
        if (found.had.length !== wants.length) return { silent: true };
        const { parts, files } = await scene(mixer, found.had, [], { lead: 0, end }, deadline);
        const last = Math.max(...wants.map((w) => w.until));
        if (last < end) {
          files.set("tail", silence(end - last));
          parts.push({
            id: "tail",
            file: "tail",
            role: "bed",
            name: "Silence",
            start: last,
            distanceM: Math.min(...wants.map((w) => w.distanceM)),
          });
        }
        const mixed = await mixer.mix(parts, files, { signal: deadline });
        return {
          silent: false,
          ...(found.made && { madeBy: "ai" as const }),
          type: mixed.mediaType,
          audio: Buffer.from(mixed.bytes).toString("base64"),
          transcript: [
            ...(found.made ? [{ id: "label", start: 0, end: 0, name: AI_LABEL }] : []),
            ...merged(mixed.transcript.filter((line) => line.id !== "tail")),
          ],
        };
      } catch {
        return { silent: true };
      }
    },
    async ambience(body, signal) {
      const turn = readTurn(body);
      if (typeof turn === "string") return turn;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      using slot = await reserve(deadline);
      if (!slot || deadline.aborted) return { silent: true };
      // The place alone: its own sound and the standing sounds heard there, nothing of the turn.
      const wants = wantsOf(turn, radio, []).filter(({ role }) => role === "bed");
      let sounds: Awaited<ReturnType<typeof have>>;
      let mixed: Awaited<ReturnType<Mixer["mix"]>>;
      try {
        sounds = await have(wants, deadline);
        if (sounds === "budget") return { silent: true, why: "budget" };
        if (sounds.had.length === 0) return { silent: true };
        const timing = { lead: 0, end: AMBIENCE_S };
        const { parts, files } = await scene(mixer, sounds.had, [], timing, deadline);
        mixed = await mixer.mix(parts, files, { signal: deadline });
      } catch {
        // Whatever stops the place's sound, a deadline or a refused mix, leaves the words alone.
        return { silent: true };
      }
      return {
        silent: false,
        ...(sounds.made ? { madeBy: "ai" as const } : {}),
        type: mixed.mediaType,
        audio: Buffer.from(mixed.bytes).toString("base64"),
        transcript: [
          ...(sounds.made ? [{ id: "label", start: 0, end: 0, name: AI_LABEL }] : []),
          ...merged(mixed.transcript),
        ],
      };
    },
  };
}
