import type { LookedScene, SceneSoundCue } from "./scene-look.js";

/** What the audio reads of a looked scene: its cues, its time and where its entities stand. */
export type AudibleScene = Pick<LookedScene, "audio" | "simulationTime" | "frames" | "entities">;

import { poseMetres } from "./world-scene-adapter.js";

export type AudioTier = "low" | "medium" | "high";
export const OPUS = "audio/ogg; codecs=opus";
export const AAC = "audio/mp4; codecs=mp4a.40.2";
/** The localStorage key holding the viewer's mute choice ("1" muted, "0" not). */
export const AUDIO_MUTED_KEY = "clockgrove.audio.muted";

export interface AudioRendition {
  readonly path: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly paddingStartFrames: number;
}
export interface AudioAsset {
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationS: number;
  readonly loop?: { readonly startFrame: number; readonly endFrame: number };
  readonly variantSet?: string;
  readonly renditions: readonly AudioRendition[];
}
/** The reviewed `audio.json`, reduced to what playback reads. */
export interface AudioIndex {
  readonly tiers: Record<AudioTier, { readonly voices: number; readonly decodedBytes: number }>;
  readonly assets: Readonly<Record<string, AudioAsset>>;
  readonly variantSets: Readonly<Record<string, readonly string[]>>;
  /**
   * Each asset's highest declared priority across the index's `presentations`: an event's
   * priority for its clip or variant-set members, +Infinity for a soundtrack. Orders decoding.
   */
  readonly priorities: Readonly<Record<string, number>>;
}
/** One cue firing resolved to a concrete asset at a simulated moment. */
export interface FiredSound {
  readonly objectId: string;
  readonly event: string;
  readonly at: bigint;
  readonly assetId: string;
  readonly priority: number;
}

const TIERS: readonly AudioTier[] = ["low", "medium", "high"];

function obj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`audio index: ${path} must be an object`);
  return value as Record<string, unknown>;
}
function num(value: unknown, path: string, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min)
    throw new Error(`audio index: ${path} must be a number >= ${min}`);
  return value;
}
function str(value: unknown, path: string): string {
  if (typeof value !== "string" || value === "")
    throw new Error(`audio index: ${path} must be a non-empty string`);
  return value;
}

/** Decodes the parsed `audio.json`; throws on a malformed index. */
export function decodeAudioIndex(value: unknown): AudioIndex {
  const root = obj(value, "index");
  if (root.version !== 1) throw new Error("audio index: unsupported version");
  const tierValues = obj(root.tiers, "tiers");
  const tiers = {} as Record<AudioTier, { voices: number; decodedBytes: number }>;
  for (const tier of TIERS) {
    const t = obj(tierValues[tier], `tiers.${tier}`);
    tiers[tier] = {
      voices: num(t.voices, `tiers.${tier}.voices`, 1),
      decodedBytes: num(t.decodedBytes, `tiers.${tier}.decodedBytes`),
    };
  }
  const assets: Record<string, AudioAsset> = {};
  for (const [id, raw] of Object.entries(obj(root.assets, "assets"))) {
    const a = obj(raw, `assets.${id}`);
    const sampleRate = num(a.sampleRate, `assets.${id}.sampleRate`, 1);
    let loop: AudioAsset["loop"];
    if (a.loop !== undefined) {
      const l = obj(a.loop, `assets.${id}.loop`);
      const startFrame = num(l.startFrame, `assets.${id}.loop.startFrame`);
      const endFrame = num(l.endFrame, `assets.${id}.loop.endFrame`);
      if (endFrame <= startFrame) throw new Error(`audio index: assets.${id}.loop is empty`);
      loop = { startFrame, endFrame };
    }
    if (!Array.isArray(a.renditions)) throw new Error(`audio index: assets.${id}.renditions`);
    const renditions = a.renditions.map((r, i): AudioRendition => {
      const p = `assets.${id}.renditions[${i}]`;
      const v = obj(r, p);
      return {
        path: str(v.path, `${p}.path`),
        mediaType: str(v.mediaType, `${p}.mediaType`),
        sha256: str(v.sha256, `${p}.sha256`),
        sampleRate: num(v.sampleRate, `${p}.sampleRate`, 1),
        channels: num(v.channels, `${p}.channels`, 1),
        paddingStartFrames: num(v.paddingStartFrames, `${p}.paddingStartFrames`),
      };
    });
    assets[id] = {
      sampleRate,
      channels: num(a.channels, `assets.${id}.channels`, 1),
      durationS: num(a.durationS, `assets.${id}.durationS`),
      ...(loop ? { loop } : {}),
      ...(a.variantSet === undefined
        ? {}
        : { variantSet: str(a.variantSet, `assets.${id}.variantSet`) }),
      renditions,
    };
  }
  const variantSets: Record<string, string[]> = {};
  for (const [subject, raw] of Object.entries(obj(root.variantSets, "variantSets"))) {
    if (!Array.isArray(raw) || raw.length === 0)
      throw new Error(`audio index: variantSets.${subject} must be a non-empty list`);
    variantSets[subject] = raw.map((m, i) => {
      const id = str(m, `variantSets.${subject}[${i}]`);
      if (!(id in assets))
        throw new Error(`audio index: variantSets.${subject} names unknown ${id}`);
      return id;
    });
  }
  const priorities: Record<string, number> = {};
  const raise = (id: string, priority: number) => {
    if (id in assets) priorities[id] = Math.max(priorities[id] ?? -Infinity, priority);
  };
  const presentations = root.presentations ?? [];
  if (!Array.isArray(presentations)) throw new Error("audio index: presentations must be a list");
  presentations.forEach((raw, i) => {
    const p = obj(raw, `presentations[${i}]`);
    if (p.soundtrack !== undefined)
      raise(
        str(obj(p.soundtrack, `presentations[${i}].soundtrack`).assetId, "soundtrack"),
        Infinity,
      );
    const events = p.events ?? [];
    if (!Array.isArray(events)) throw new Error(`audio index: presentations[${i}].events`);
    events.forEach((rawEvent, j) => {
      const path = `presentations[${i}].events[${j}]`;
      const e = obj(rawEvent, path);
      const priority = num(e.priority, `${path}.priority`, -Infinity);
      if (e.assetId !== undefined) raise(str(e.assetId, `${path}.assetId`), priority);
      if (e.variantSet !== undefined)
        for (const id of variantSets[str(e.variantSet, `${path}.variantSet`)] ?? [])
          raise(id, priority);
    });
  });
  return { tiers, assets, variantSets, priorities };
}

/** Fetches `/audio.json`; undefined (no audio) when it is missing, not OK, or not an audio index. */
export async function loadAudioIndex(
  fetcher: typeof fetch = fetch,
): Promise<AudioIndex | undefined> {
  try {
    const response = await fetcher("/audio.json");
    if (!response.ok) return undefined;
    return decodeAudioIndex(await response.json());
  } catch {
    return undefined;
  }
}

/** Ogg Opus where the browser decodes it, else the AAC-LC `.m4a`; undefined when neither exists. */
export function chooseRendition(
  asset: AudioAsset,
  canPlayType: (mediaType: string) => string,
): AudioRendition | undefined {
  const opus = asset.renditions.find((r) => r.mediaType === OPUS);
  if (opus && canPlayType(OPUS) !== "") return opus;
  return asset.renditions.find((r) => r.mediaType === AAC);
}

/** Playback offset of a rendition: its encoder delay, in seconds. */
export function startOffset(rendition: AudioRendition): number {
  return rendition.paddingStartFrames / rendition.sampleRate;
}

/** Loop points in the rendition's timeline: master frames rescaled to its rate, then padded. */
export function loopSeconds(
  asset: AudioAsset,
  rendition: AudioRendition,
): { start: number; end: number } | undefined {
  if (!asset.loop) return undefined;
  const pad = startOffset(rendition);
  return {
    start: asset.loop.startFrame / asset.sampleRate + pad,
    end: asset.loop.endFrame / asset.sampleRate + pad,
  };
}

/** Decision: 32-bit FNV-1a over UTF-16 code units; deterministic, so replays pick the same variants. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

function* firings(cue: SceneSoundCue, after: bigint, upTo: bigint): Generator<bigint> {
  if (cue.everyMs === undefined) {
    if (cue.since > after && cue.since <= upTo) yield cue.since;
    return;
  }
  const every = BigInt(cue.everyMs);
  const first = after < cue.since ? 0n : (after - cue.since) / every + 1n;
  for (let t = cue.since + first * every; t <= upTo; t += every) {
    if (cue.until !== undefined && t >= cue.until) return;
    yield t;
  }
}

/**
 * The sounds `next` makes audible since `previous`: every cue firing at a moment t with
 * previous.simulationTime < t <= next.simulationTime. The first projection is a baseline and fires
 * nothing. Variant sets avoid repeating the previous pick of the same actor and event (`lastPick`).
 */
export function soundsBetween(
  previous: AudibleScene | undefined,
  next: AudibleScene,
  index: AudioIndex,
  lastPick: Map<string, string>,
): FiredSound[] {
  if (!previous || !next.audio) return [];
  const raw: { cue: SceneSoundCue; at: bigint }[] = [];
  for (const cue of next.audio.cues)
    for (const at of firings(cue, previous.simulationTime, next.simulationTime))
      raw.push({ cue, at });
  raw.sort(
    (a, b) =>
      (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) ||
      (a.cue.objectId < b.cue.objectId ? -1 : a.cue.objectId > b.cue.objectId ? 1 : 0) ||
      (a.cue.event < b.cue.event ? -1 : a.cue.event > b.cue.event ? 1 : 0),
  );
  const fired: FiredSound[] = [];
  for (const { cue, at } of raw) {
    let assetId = cue.assetId;
    if (assetId === undefined && cue.variantSet !== undefined) {
      const members = index.variantSets[cue.variantSet];
      if (!members?.length) continue;
      const key = `${cue.objectId}\0${cue.event}`;
      const pool = members.length > 1 ? members.filter((m) => m !== lastPick.get(key)) : members;
      assetId = pool[fnv1a(`${key}\0${at}`) % pool.length];
      if (assetId === undefined) continue;
      lastPick.set(key, assetId);
    }
    if (assetId === undefined) continue;
    fired.push({ objectId: cue.objectId, event: cue.event, at, assetId, priority: cue.priority });
  }
  return fired;
}

/** What the browser provides; tests substitute a fake. */
export interface AudioHost {
  createContext(): AudioContext;
  fetch(path: string): Promise<ArrayBuffer>;
  canPlayType(mediaType: string): string;
  storage?: Pick<Storage, "getItem" | "setItem">;
}
export function browserAudioHost(): AudioHost {
  let storage: AudioHost["storage"];
  try {
    storage = localStorage;
  } catch {
    storage = undefined;
  }
  const probe = document.createElement("audio");
  return {
    createContext: () => new AudioContext(),
    fetch: async (path) => (await fetch(`/${path}`)).arrayBuffer(),
    canPlayType: (mediaType) => probe.canPlayType(mediaType),
    ...(storage ? { storage } : {}),
  };
}

/**
 * Calls `onGesture` on each user-activation event (HTML's activation-triggering input: pointerup,
 * touchend, click, and keydown other than Escape; pointerdown activates only for a mouse, so it is
 * not used) until it returns true, meaning the audio is running; returns a detach. Browser autoplay
 * rules, iOS Safari's included, let a context resume only inside such an event, so each one retries.
 */
export function attachFirstGesture(target: EventTarget, onGesture: () => boolean): () => void {
  const events = ["pointerup", "touchend", "click", "keydown"];
  const detach = () => {
    for (const e of events) target.removeEventListener(e, handle, { capture: true });
  };
  function handle(event: Event) {
    if (event.type === "keydown" && (event as KeyboardEvent).key === "Escape") return;
    if (onGesture()) detach();
  }
  for (const e of events) target.addEventListener(e, handle, { capture: true });
  return detach;
}

/** Decision: an interval's sounds are spread over at most 1 s of audio time, so a late projection stays prompt. */
const MAX_SPREAD_S = 1;
/** Decision: firings more than 1 s of simulated time before the projection are not replayed. */
const CATCH_UP_MS = 1000n;

interface Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
/** Each projected entity's position in Web Audio space (x east, y up, z = -north), in metres. */
function spots(projection: AudibleScene): Map<string, Point> {
  const frames = new Map(projection.frames.map((f) => [f.frameId, f]));
  const out = new Map<string, Point>();
  for (const e of projection.entities) {
    const at = poseMetres(frames, e.pose);
    if (at) out.set(e.objectId as string, { x: at.x, y: at.elevation, z: -at.y });
  }
  return out;
}
function mean(points: readonly Point[]): Point {
  if (points.length === 0) return { x: 0, y: 0, z: 0 };
  const sum = (k: keyof Point) => points.reduce((s, p) => s + p[k], 0) / points.length;
  return { x: sum("x"), y: sum("y"), z: sum("z") };
}
function lerp(a: Point, b: Point, f: number): Point {
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
}

interface Voice {
  readonly source: AudioBufferSourceNode;
  readonly priority: number;
  readonly soundtrack: boolean;
}

/** Web Audio presentation of the scene's sound cues. Audio is presentation only, never state. */
export class WorldAudio {
  droppedSounds = 0;
  private context: AudioContext | undefined;
  private master: GainNode | undefined;
  private music: GainNode | undefined;
  private effects: GainNode | undefined;
  private tier: AudioTier = "low";
  private isMuted: boolean;
  private latest: AudibleScene | undefined;
  private previous: AudibleScene | undefined;
  private readonly lastPick = new Map<string, string>();
  private readonly buffers = new Map<string, AudioBuffer>();
  /** The clips the current tier's budget keeps, by priority; anything else is evicted or discarded. */
  private desired = new Set<string>();
  /** The audio clock when the previous projection was presented; spreads the next interval's sounds. */
  private presentedAt: number | undefined;
  private readonly pending = new Set<string>();
  private readonly failed = new Set<string>();
  private decodedBytes = 0;
  private readonly bytesOf = new Map<string, number>();
  private readonly voices = new Set<Voice>();
  private soundtrackId: string | undefined;
  private destroyed = false;

  constructor(
    private readonly index: AudioIndex,
    private readonly host: AudioHost,
  ) {
    let stored: string | null = null;
    try {
      stored = host.storage?.getItem(AUDIO_MUTED_KEY) ?? null;
    } catch {}
    this.isMuted = stored === "1";
  }

  get muted(): boolean {
    return this.isMuted;
  }
  get state(): Readonly<{
    started: boolean;
    muted: boolean;
    droppedSounds: number;
    voices: number;
  }> {
    return {
      started: this.context !== undefined,
      muted: this.isMuted,
      droppedSounds: this.droppedSounds,
      voices: this.voices.size,
    };
  }

  /** Downgrading evicts the lowest-priority clips until the new tier's decoded budget holds. */
  setTier(tier: AudioTier): void {
    this.tier = tier;
    if (this.context) this.decodePass();
  }

  setMuted(muted: boolean): void {
    this.isMuted = muted;
    try {
      this.host.storage?.setItem(AUDIO_MUTED_KEY, muted ? "1" : "0");
    } catch {}
    // Decision: a 10 ms time constant (gone to under 1% within 50 ms) silences at once without
    // the click a step change of gain makes mid-waveform.
    if (this.master && this.context)
      this.master.gain.setTargetAtTime(muted ? 0 : 1, this.context.currentTime, 0.01);
  }

  /**
   * One user-activation event: starts the engine on the first, and asks a context that is still not
   * running to resume on each later one. True once the context runs, so the caller stops listening.
   */
  gesture(): boolean {
    if (this.destroyed) return true;
    if (!this.context) {
      void this.start();
    } else if (this.context.state !== "running") {
      void Promise.resolve(this.context.resume()).catch(() => undefined);
    }
    return this.context?.state === "running";
  }

  /** Called by the first user gesture: builds the graph, decodes within budget, starts the soundtrack. */
  async start(): Promise<void> {
    if (this.context || this.destroyed) return;
    const context = this.host.createContext();
    this.context = context;
    this.master = context.createGain();
    this.master.gain.value = this.isMuted ? 0 : 1;
    this.master.connect(context.destination);
    this.music = context.createGain();
    this.effects = context.createGain();
    this.music.connect(this.master);
    this.effects.connect(this.master);
    // Not awaited: a context without an output device may never report running, yet decodes.
    void Promise.resolve(context.resume()).catch(() => undefined);
    await Promise.all(this.decodePass());
    this.startSoundtrack();
  }

  /**
   * Presents a committed projection: plays the sounds that fired since the previous one, each
   * delayed by its moment's place in the interval, spread over the audio-clock time since the
   * previous projection was presented (at most MAX_SPREAD_S), and positioned where the actor was at
   * that moment. Firings older than CATCH_UP_MS of simulated time are not played (a reconnect or a
   * hidden tab does not replay a burst). Variant picks advance on every projection, before the first
   * gesture and while muted too, so the members heard depend on the committed projections alone.
   */
  present(projection: AudibleScene): void {
    const previous = this.previous;
    this.previous = projection;
    this.latest = projection;
    const sounds = soundsBetween(previous, projection, this.index, this.lastPick);
    const { context } = this;
    if (!context) return;
    const now = context.currentTime;
    const since = this.presentedAt;
    this.presentedAt = now;
    this.decodePass();
    this.startSoundtrack();
    if (this.isMuted || !previous || sounds.length === 0) return;
    const span = Number(projection.simulationTime - previous.simulationTime);
    const spread = since === undefined ? 0 : Math.min(Math.max(now - since, 0), MAX_SPREAD_S);
    const before = spots(previous);
    const after = spots(projection);
    const listener = mean([...after.values()]);
    this.placeListener(context.listener, listener);
    const oldest = projection.simulationTime - CATCH_UP_MS;
    for (const sound of sounds) {
      if (sound.at <= oldest) continue;
      const f = span > 0 ? Number(sound.at - previous.simulationTime) / span : 1;
      const a = before.get(sound.objectId);
      const b = after.get(sound.objectId) ?? a;
      const emitter = b ? (a ? lerp(a, b, f) : b) : listener;
      this.play(sound, emitter, now + f * spread);
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const voice of this.voices) {
      voice.source.onended = null;
      try {
        voice.source.stop();
      } catch {}
    }
    this.voices.clear();
    void this.context?.close();
    this.context = undefined;
  }

  private rendition(assetId: string): AudioRendition | undefined {
    const asset = this.index.assets[assetId];
    return asset && chooseRendition(asset, (m) => this.host.canPlayType(m));
  }

  /**
   * Keeps, greedily by priority (the soundtrack first, then the highest of a live cue's and the
   * index's declared event priorities, then id), the clips that fit the tier's `decodedBytes`;
   * decodes the kept ones not yet decoded and evicts decoded ones that no longer fit. Clips bound
   * to no event come last.
   */
  private decodePass(): Promise<void>[] {
    const priority = new Map<string, number>(Object.entries(this.index.priorities));
    const want = (id: string, p: number) =>
      priority.set(id, Math.max(priority.get(id) ?? -Infinity, p));
    const audio = this.latest?.audio;
    for (const cue of audio?.cues ?? []) {
      const ids = cue.assetId
        ? [cue.assetId]
        : (this.index.variantSets[cue.variantSet ?? ""] ?? []);
      for (const id of ids) want(id, cue.priority);
    }
    if (audio?.soundtrack) {
      this.soundtrackId = audio.soundtrack.assetId;
      want(this.soundtrackId, Infinity);
    }
    const rank = (id: string) => priority.get(id) ?? -Infinity;
    const order = Object.keys(this.index.assets).sort((a, b) =>
      rank(a) === rank(b) ? (a < b ? -1 : 1) : rank(b) > rank(a) ? 1 : -1,
    );
    const budget = this.index.tiers[this.tier].decodedBytes;
    const desired = new Set<string>();
    let kept = 0;
    for (const id of order) {
      if (this.failed.has(id)) continue;
      const bytes = this.sizeOf(id);
      if (bytes === undefined || kept + bytes > budget) continue;
      desired.add(id);
      kept += bytes;
    }
    this.desired = desired;
    for (const id of [...this.buffers.keys()])
      if (!desired.has(id)) {
        this.buffers.delete(id);
        this.decodedBytes -= this.bytesOf.get(id) ?? 0;
      }
    const started: Promise<void>[] = [];
    for (const id of desired) {
      if (this.buffers.has(id) || this.pending.has(id)) continue;
      const rendition = this.rendition(id);
      const bytes = this.sizeOf(id);
      if (!rendition || bytes === undefined) continue;
      this.decodedBytes += bytes;
      this.bytesOf.set(id, bytes);
      this.pending.add(id);
      started.push(this.decode(id, rendition));
    }
    return started;
  }

  /** Estimated decoded size: duration × the chosen rendition's rate × channels × 4-byte floats. */
  private sizeOf(id: string): number | undefined {
    const asset = this.index.assets[id];
    const rendition = this.rendition(id);
    return asset && rendition
      ? asset.durationS * rendition.sampleRate * rendition.channels * 4
      : undefined;
  }

  private async decode(id: string, rendition: AudioRendition): Promise<void> {
    try {
      const data = await this.host.fetch(rendition.path);
      const buffer = await this.context?.decodeAudioData(data);
      if (buffer && !this.destroyed && this.desired.has(id)) this.buffers.set(id, buffer);
      else this.decodedBytes -= this.bytesOf.get(id) ?? 0;
    } catch {
      this.failed.add(id);
      this.decodedBytes -= this.bytesOf.get(id) ?? 0;
    } finally {
      this.pending.delete(id);
    }
    if (id === this.soundtrackId) this.startSoundtrack();
  }

  private startSoundtrack(): void {
    const { context, music, soundtrackId } = this;
    if (!context || !music || soundtrackId === undefined) return;
    if ([...this.voices].some((v) => v.soundtrack)) return;
    const buffer = this.buffers.get(soundtrackId);
    const asset = this.index.assets[soundtrackId];
    const rendition = this.rendition(soundtrackId);
    if (!buffer || !asset || !rendition) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const loop = loopSeconds(asset, rendition);
    if (loop) {
      source.loopStart = loop.start;
      source.loopEnd = loop.end;
    }
    source.connect(music);
    this.track({ source, priority: Number.POSITIVE_INFINITY, soundtrack: true });
    source.start(0, startOffset(rendition));
  }

  private track(voice: Voice): void {
    this.voices.add(voice);
    voice.source.onended = () => this.voices.delete(voice);
  }

  /** Decision: a sound needs a voice; a full budget steals the lowest-priority lower one-shot, else drops. */
  private play(sound: FiredSound, at: Point, when: number): void {
    const { context, effects } = this;
    const buffer = this.buffers.get(sound.assetId);
    const rendition = this.rendition(sound.assetId);
    if (!context || !effects || !rendition) return;
    // A clip still decoding is skipped; one the decoded-memory budget left out is a drop.
    if (!buffer) {
      if (!this.pending.has(sound.assetId)) this.droppedSounds++;
      return;
    }
    if (this.voices.size >= this.index.tiers[this.tier].voices) {
      let victim: Voice | undefined;
      for (const v of this.voices)
        if (
          !v.soundtrack &&
          v.priority < sound.priority &&
          (!victim || v.priority < victim.priority)
        )
          victim = v;
      if (!victim) {
        this.droppedSounds++;
        return;
      }
      this.voices.delete(victim);
      victim.source.onended = null;
      victim.source.stop();
    }
    const panner = context.createPanner();
    panner.panningModel = "equalpower";
    panner.distanceModel = "inverse";
    panner.refDistance = 2; // Decision: full level within 2 m of the listener.
    // Decision: the Web Audio default rolloff, so the inverse model halves the level (-6 dB) each
    // time the distance doubles beyond 2 m, the free-field point-source law.
    panner.rolloffFactor = 1;
    this.placePanner(panner, at);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(panner);
    panner.connect(effects);
    this.track({ source, priority: sound.priority, soundtrack: false });
    source.start(when, startOffset(rendition));
  }

  private placeListener(l: AudioListener, p: Point): void {
    if (l.positionX) {
      l.positionX.value = p.x;
      l.positionY.value = p.y;
      l.positionZ.value = p.z;
    } else l.setPosition(p.x, p.y, p.z);
  }

  private placePanner(n: PannerNode, p: Point): void {
    if (n.positionX) {
      n.positionX.value = p.x;
      n.positionY.value = p.y;
      n.positionZ.value = p.z;
    } else n.setPosition(p.x, p.y, p.z);
  }
}
