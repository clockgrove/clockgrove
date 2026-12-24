// A turn as a radio play: the script spoken in the world's voices, every line heard back against its
// words, over the place's sound and the sounds the visitor hears from their directions. The desk only
// chooses what goes in; Assetgrove's library speaks, checks and mixes. The place's sound can also
// play alone.
import { createHash } from "node:crypto";
import type { PrivateGameAnswer } from "@clockgrove/client";
import type { Desk, PassHolder } from "../desk.js";
import type { Look, LookRadio } from "../picture/look.js";
import { buildView, decodeAnswer, type View } from "../picture/view.js";
import type { Mixer, MixLine, MixPart, PaintingShelf, SpokenLine } from "../ports.js";
import { panOf, type ScriptLine, scriptOf } from "./script.js";
import type { NoSound, SetSound, SoundSource } from "./set.js";

/** The first words of every AI-made clip's answer and transcript. */
export const AI_LABEL = "Made by AI.";
/** Decision: speech, its checks and the mix of one turn take well under a minute. */
export const RADIO_DEADLINE_MS = 60_000;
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
  | { readonly silent: true };

export interface Radio {
  play(
    holder: PassHolder,
    body: { readonly answer: unknown; readonly before?: unknown },
    signal: AbortSignal,
  ): Promise<Played | "invalid" | "nothing">;
  ambience(
    body: { readonly answer: unknown; readonly before?: unknown },
    signal: AbortSignal,
  ): Promise<Ambience | "invalid" | "nothing">;
}

export interface RadioDeps {
  readonly desk: Pick<Desk, "speak" | "checkLine" | "makers">;
  readonly look: Look & { readonly radio: LookRadio };
  readonly mixer: Mixer;
  readonly sounds: SoundSource;
  /** Plays kept for their moments, as `radio/<moment>`. */
  readonly shelf: PaintingShelf;
  readonly deadlineMs?: number;
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const keyWords = (key: string) => key.replaceAll(/[._:-]+/g, " ").trim();

/** One sound the scene wants, and where it plays. `until` absent: to the end. */
interface Want {
  readonly key: string;
  readonly kind: "sound-effect" | "ambience";
  readonly prompt: string;
  readonly name: string;
  readonly role: "bed" | "effect";
  readonly from: number | { readonly line: number };
  readonly until?: { readonly line: number };
  readonly exit?: string;
}

/**
 * The sounds of a place and turn: the place's own sound, each standing sound heard (one that
 * stopped this turn plays until the line telling it, one that started from that line), and, when
 * the turn has them, footsteps on arriving, a door that opened or shut, and each thing dropped.
 */
export function wantsOf(
  view: View,
  answer: PrivateGameAnswer,
  before: PrivateGameAnswer | undefined,
  radio: LookRadio,
  script: readonly ScriptLine[],
): Want[] {
  const place = radio.places.get(view.place);
  const wants: Want[] = [];
  if (place?.ambience !== undefined)
    wants.push({
      key: place.ambience,
      kind: "ambience",
      prompt: `${keyWords(place.ambience)}, the sound of ${view.place}`,
      name: `${view.place}: ${keyWords(place.ambience)}.`,
      role: "bed",
      from: 0,
    });
  const lineOf = (sound: string, kind: string) =>
    script.findIndex((line) => line.change?.sound === sound && line.change.kind === kind);
  const heard = new Map((answer.heard ?? []).map((entry) => [entry.sound, entry]));
  const earlier = before?.heard ?? [];
  for (const entry of [...heard.values(), ...earlier.filter(({ sound }) => !heard.has(sound))]) {
    const stopped = lineOf(entry.sound, "sound-stopped");
    const started = lineOf(entry.sound, "sound-returned");
    // A sound heard before and not now, with no line telling it, is not in this turn: the visitor
    // walked out of its reach. One told stopping plays until its line, on a move too.
    if (!heard.has(entry.sound) && stopped === -1) continue;
    const key = radio.sounds.get(entry.sound) ?? `heard:${entry.sound}`;
    wants.push({
      key,
      kind: "ambience",
      prompt: entry.sound,
      name: entry.text,
      role: "bed",
      from: started === -1 ? 0 : { line: started },
      ...(heard.has(entry.sound) || stopped === -1 ? {} : { until: { line: stopped } }),
      ...(entry.exit === undefined ? {} : { exit: entry.exit }),
    });
  }
  const floor = place?.floor;
  if (view.since?.from !== undefined) {
    const key = floor === undefined ? "footsteps" : `footsteps.${floor}`;
    wants.push({
      key,
      kind: "sound-effect",
      prompt: `footsteps${floor === undefined ? "" : ` on ${floor}`}`,
      name: "Footsteps.",
      role: "effect",
      from: 0,
    });
  }
  const stayed = view.since?.from === undefined;
  const fastened = new Map((before?.fastenings ?? []).map((entry) => [entry.target, entry]));
  const door = (answer.fastenings ?? []).some((entry) => {
    const was = fastened.get(entry.target)?.condition;
    return stayed && was !== undefined && was !== entry.condition;
  });
  if (door)
    wants.push({
      key: "door",
      kind: "sound-effect",
      prompt: "a door",
      name: "A door.",
      role: "effect",
      from: 0,
    });
  if (stayed && floor !== undefined) {
    const carried = new Set((before?.inventory ?? []).map(({ id }) => id));
    for (const thing of view.things.filter(({ id }) => carried.has(id))) {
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
  return wants;
}

/** A sound and how long it plays. */
interface Had {
  readonly want: Want;
  readonly sound: SetSound;
  readonly seconds: number;
}

/** The parts of a scene: speech at its offsets, each sound repeated over its time and cut to end. */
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
    files.set(`line-${index + 1}`, line.bytes);
    parts.push({
      id: `line-${index + 1}`,
      file: `line-${index + 1}`,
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
      ...(want.exit === undefined ? {} : { pan: panOf(want.exit), distanceM: AWAY_M }),
    };
    if (want.role === "effect") {
      files.set(id, sound.bytes);
      parts.push({ id, file: id, start: at(want.from), ...placed });
      continue;
    }
    const from = at(want.from);
    const until = want.until === undefined ? end : at(want.until);
    files.set(id, sound.bytes);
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
  const { desk, look, mixer, sounds, shelf } = deps;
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

  function decode(body: { readonly answer: unknown; readonly before?: unknown }) {
    try {
      const answer = decodeAnswer(body.answer);
      const before = body.before === undefined ? undefined : decodeAnswer(body.before);
      return { answer, before, view: buildView(answer, before) };
    } catch {
      return undefined;
    }
  }

  /** Every wanted sound that can be had; `budget` stops the whole play. */
  async function have(wants: readonly Want[], signal: AbortSignal) {
    const had: Had[] = [];
    let made = false;
    for (const want of wants) {
      const sound: SetSound | NoSound = await sounds.sound(want.key, want, signal);
      if (sound === "budget") return "budget" as const;
      // A sound that can't be made is left out: the clip then lacks a sound, never says more.
      if (typeof sound === "string") continue;
      made ||= sound.made === true;
      had.push({ want, sound, seconds: await mixer.seconds(sound.bytes, { signal }) });
    }
    return { had, made };
  }

  return {
    async play(holder, body, signal) {
      const decoded = decode(body);
      if (decoded === undefined) return "invalid";
      const { answer, before, view } = decoded;
      if (view === undefined) return "nothing";
      const script = scriptOf(answer, before, radio);
      const words = script.map((line) => line.words);
      const unsent = (why: Unsent): Played => ({ sent: false, why, words });
      const wants = wantsOf(view, answer, before, radio, script);
      if (script.length === 0 && !wants.some(({ role }) => role === "effect"))
        return unsent("quiet");
      const moment = sha256(
        JSON.stringify([
          holder.world,
          holder.holder,
          answer.gameId,
          answer.guestId,
          answer.turn,
          script,
          wants,
          lookDigest,
        ]),
      );
      const stored = await shelf.read(moment).catch(() => undefined);
      if (stored !== undefined) return JSON.parse(new TextDecoder().decode(stored.bytes)) as Played;
      if (desk.makers()?.speaks !== true) return unsent("off");
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      const failed = (error: string): Played =>
        unsent(
          error === "off" || error === "budget"
            ? error
            : deadline.aborted && !signal.aborted
              ? "timeout"
              : "failed",
        );
      const spoken =
        script.length === 0
          ? { ok: true as const, value: [] }
          : await desk.speak(script, { signal: deadline });
      if (!spoken.ok) return failed(spoken.error);
      for (const line of spoken.value) {
        const checked = await desk.checkLine(line, { signal: deadline });
        if (!checked.ok) return failed(checked.error);
        // A line heard back as other words, or not clearly, is never sent.
        if (checked.value !== "pass") return unsent("check");
      }
      const last = spoken.value.at(-1);
      try {
        const sounds = await have(wants, deadline);
        if (sounds === "budget") return unsent("budget");
        // What happens first (footsteps, a door, a drop) sounds before the first line tells of it.
        const effects = sounds.had.filter(({ want }) => want.role === "effect");
        const lead = Math.max(0, ...effects.map(({ seconds }) => seconds)) + LEAD_S;
        const end = lead + (last === undefined ? 0 : last.offset + last.durationS) + TAIL_S;
        const { parts, files } = await scene(
          mixer,
          sounds.had,
          spoken.value,
          { lead, end },
          deadline,
        );
        const mixed = await mixer.mix(parts, files, { signal: deadline });
        const transcript = merged(mixed.transcript);
        const played: Played = {
          sent: true,
          madeBy: "ai",
          label: AI_LABEL,
          source: mixed.source,
          type: mixed.mediaType,
          audio: Buffer.from(mixed.bytes).toString("base64"),
          transcript: [{ id: "label", start: 0, end: 0, name: AI_LABEL }, ...transcript],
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

    async ambience(body, signal) {
      const decoded = decode(body);
      if (decoded === undefined) return "invalid";
      const { answer, before, view } = decoded;
      if (view === undefined) return "nothing";
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      // The place alone: its own sound and the standing sounds heard there, nothing of the turn.
      const wants = wantsOf(view, answer, before, radio, []).filter(
        ({ role, until }) => role === "bed" && until === undefined,
      );
      let sounds: Awaited<ReturnType<typeof have>>;
      let mixed: Awaited<ReturnType<Mixer["mix"]>>;
      try {
        sounds = await have(wants, deadline);
        if (sounds === "budget" || sounds.had.length === 0) return { silent: true };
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
