// The sounds a radio play is made of. Common ones come from a ready-made set the owner can replace;
// a sound the set lacks is made once through the factory's making and kept in the owner's store.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import wavefile from "wavefile";

// wavefile is CommonJS: Node gives its exports as the default.
const { WaveFile } = wavefile;

import type { MakingJobs } from "../making.js";
import type { PaintingShelf } from "../ports.js";
import { ConfigError } from "../settings.js";

/** A sound to play: its bytes, and whether a model made it because the set lacked it. */
export interface SetSound {
  readonly bytes: Uint8Array;
  readonly made?: true;
}

export type SoundSet = ReadonlyMap<string, SetSound>;

/** Decision: the floors and materials the ready-made set has a drop for. */
export const SET_FLOORS = ["stone", "wood"] as const;
export const SET_MATERIALS = ["wood", "metal", "glass", "stone", "cloth"] as const;
/** Decision: the set's rate; Assetgrove's mixer resamples to the profile's 24 kHz. */
const RATE = 24_000;
export const SET_FILE = "set.json";
/** Decision: a set sound is a short cue or loop; a bigger file is a mistake. */
export const MAX_SET_SOUND_BYTES = 4 * 1024 * 1024;

/** A seeded generator (mulberry32), so the ready-made set is the same bytes every start. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Silent tail for a requested interval that ends after its last sound. */
export function silence(seconds: number) {
  return wav(new Float32Array(Math.round(RATE * seconds)));
}

function wav(samples: Float32Array): Uint8Array {
  const file = new WaveFile();
  file.fromScratch(1, RATE, "32f", samples);
  return file.toBuffer();
}

/** Noise through a one-pole low-pass: `cutoff` 0..1, lower is darker. */
function noise(seconds: number, seed: number, cutoff: number, level: (t: number) => number) {
  const next = random(seed);
  const out = new Float32Array(Math.round(seconds * RATE));
  let low = 0;
  for (let i = 0; i < out.length; i++) {
    low += cutoff * (next() * 2 - 1 - low);
    out[i] = low * level(i / RATE);
  }
  return out;
}

/** A struck thing: a decaying tone at `hz` over a short noise burst. */
function strike(
  out: Float32Array,
  at: number,
  hz: number,
  decay: number,
  bright: number,
  seed = 1,
) {
  const next = random(seed);
  const start = Math.round(at * RATE);
  for (let i = 0; start + i < out.length; i++) {
    const t = i / RATE;
    const envelope = Math.exp(-t / decay);
    if (envelope < 1e-4) break;
    const burst = t < 0.01 ? (next() * 2 - 1) * bright * (1 - t / 0.01) : 0;
    out[start + i] =
      (out[start + i] ?? 0) + 0.6 * envelope * Math.sin(2 * Math.PI * hz * t) + burst;
  }
}

// Decision: how each material and floor rings when struck: pitch in Hz, decay in seconds, and
// brightness of the first click. Glass and metal ring; wood, stone and cloth thud.
const MATERIAL: Record<(typeof SET_MATERIALS)[number], [number, number, number]> = {
  wood: [320, 0.05, 0.4],
  metal: [880, 0.4, 0.6],
  glass: [2400, 0.3, 0.8],
  stone: [180, 0.04, 0.5],
  cloth: [120, 0.02, 0.1],
};
const FLOOR: Record<(typeof SET_FLOORS)[number], [number, number]> = {
  stone: [90, 0.03],
  wood: [140, 0.08],
};

// Decision: four soft heel strikes at the usual walking pace. A longer decay than
// the stone click keeps the steps audible alongside a short spoken line.
function plainSteps(): Float32Array {
  const samples = new Float32Array(2 * RATE);
  for (const at of [0.1, 0.55, 1, 1.45]) strike(samples, at, 180, 0.1, 0.2, Math.round(at * 10));
  return samples;
}

function doorSamples() {
  const door = noise(1.5, 14, 0.05, (t) => (t < 1 ? 0.3 * Math.sin(Math.PI * t) : 0));
  strike(door, 1.05, 70, 0.12, 0.6);
  return door;
}

export function doorSound() {
  return wav(doorSamples());
}

/** Use the ready-made wind at clip length for author previews without recorded beds. */
export function previewWind(seconds: number) {
  return wav(noise(seconds, 11, 0.02, (t) => 0.5 + 0.3 * Math.sin(t * 1.3)));
}

/** The ready-made set, made by code: the same bytes on every start. */
export function readySet(): SoundSet {
  const set = new Map<string, SetSound>();
  // A command constructs a fresh set for one play. Encode only the cues it reads.
  function add(key: string, samples: () => Float32Array) {
    let bytes: Uint8Array | undefined;
    set.set(key, {
      get bytes() {
        return (bytes ??= wav(samples()));
      },
    });
  }
  add("wind", () => noise(4, 11, 0.02, (t) => 0.5 + 0.3 * Math.sin(t * 1.3)));
  add("water", () => {
    const water = noise(4, 12, 0.3, () => 0.15);
    const drip = random(13);
    for (let i = 0; i < 12; i++) strike(water, drip() * 3.8, 600 + drip() * 900, 0.03, 0, i + 20);
    return water;
  });
  for (const floor of SET_FLOORS) {
    add(`footsteps.${floor}`, () => {
      const steps = new Float32Array(2 * RATE);
      const [hz, decay] = FLOOR[floor];
      for (const at of [0.1, 0.55, 1.0, 1.45])
        strike(steps, at, hz, decay, 0.5, Math.round(at * 10));
      return steps;
    });
  }
  set.set("footsteps", set.get("footsteps.stone") as SetSound);
  add("footsteps.dark", plainSteps);
  add("door", doorSamples);
  for (const material of SET_MATERIALS)
    for (const floor of SET_FLOORS) {
      add(`drop.${material}.${floor}`, () => {
        const fall = new Float32Array(Math.round(1 * RATE));
        const [hz, decay, bright] = MATERIAL[material];
        const [floorHz, floorDecay] = FLOOR[floor];
        strike(fall, 0.02, floorHz, floorDecay, 0.2);
        strike(fall, 0.02, hz, decay, bright);
        return fall;
      });
    }
  return set;
}

/**
 * The owner's own set, replacing the ready-made one: `set.json` in `directory` maps each key to a
 * file inside the directory, in any format Assetgrove's mixer reads.
 */
export async function readSet(directory: string): Promise<SoundSet> {
  return parseSet(JSON.parse(await readFile(join(directory, SET_FILE), "utf8")), (path) =>
    readFile(join(directory, path)),
  );
}
export async function parseSet(
  source: unknown,
  read: (path: string) => Promise<Uint8Array>,
): Promise<SoundSet> {
  const fail = (problem: string): never => {
    throw new ConfigError(`${SET_FILE} ${problem}`);
  };

  if (typeof source !== "object" || source === null || Array.isArray(source))
    fail("must be an object");
  const set = new Map<string, SetSound>();
  for (const [key, file] of Object.entries(source as Record<string, unknown>)) {
    const field = `entry[${set.size}]`;
    if (typeof file !== "string" || file.trim() === "") fail(`${field}: must name a file`);
    const clean = normalize(file as string);
    if (isAbsolute(clean) || clean.split(sep).includes(".."))
      fail(`${field}: the file must be inside the set's directory`);
    const bytes = await read(clean).catch(() => fail(`${field}: cannot read sound file`));
    if (bytes.length === 0 || bytes.length > MAX_SET_SOUND_BYTES)
      fail(`${field}: must be 1 byte to ${MAX_SET_SOUND_BYTES} bytes`);
    set.set(key, { bytes });
  }
  return set;
}

/** Why a sound could not be had: making is off or spent, or the making failed. */
export type NoSound = "off" | "budget" | "failed";

export interface SoundSource {
  /** The set's sound for `key`; else the one made for it before; else one made now and kept. */
  sound(
    key: string,
    want: {
      readonly prompt: string;
      readonly name: string;
      readonly kind: "sound-effect" | "ambience";
    },
    signal: AbortSignal,
  ): Promise<SetSound | NoSound>;
}

export const soundName = (key: string, kind: string) =>
  createHash("sha256")
    .update(JSON.stringify([key, kind]))
    .digest("hex");

export function soundSource(
  set: SoundSet,
  factory: Pick<MakingJobs, "make">,
  shelf: PaintingShelf,
): SoundSource {
  return {
    async sound(key, want, signal) {
      const ready = set.get(key);
      if (ready !== undefined) return ready;
      if (key === "footsteps.dark") return set.get("footsteps") ?? { bytes: wav(plainSteps()) };
      // Kept by key and kind: a sound heard from another side is the same sound.
      const name = soundName(key, want.kind);
      const kept = await shelf.read(name).catch(() => undefined);
      if (kept !== undefined) return { bytes: kept.bytes, made: true };
      const made = await factory.make({ kind: want.kind, prompt: want.prompt }, { signal });
      if (!made.ok) return made.error === "off" || made.error === "budget" ? made.error : "failed";
      // A sound made is kept even when the play it was made for isn't sent.
      await shelf.put(name, made.value).catch(() => undefined);
      return { bytes: made.value.bytes, made: true };
    },
  };
}
