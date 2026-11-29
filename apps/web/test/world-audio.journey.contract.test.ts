import { readFileSync } from "node:fs";
import {
  decodeScenePatch,
  decodeSceneProjection,
  type SceneProjection,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { scenePatchOperations } from "../../runtime/src/scene-delivery.js";
import { decodeScenePresentations, sceneAudio } from "../../runtime/src/scene-presentation.js";
import {
  AUDIO_MUTED_KEY,
  attachFirstGesture,
  decodeAudioIndex,
  soundsBetween,
  WorldAudio,
} from "../src/world-audio.js";
import { applyScenePatch } from "../src/world-scene-adapter.js";

const read = (url: string) => readFileSync(new URL(url, import.meta.url), "utf8");
const reviewed = "../../../worlds/fixture/assets/reviewed/";
const rawIndex = JSON.parse(read(`${reviewed}audio.json`));
const golden = JSON.parse(
  read("../../../packages/contracts/test/fixtures/realtime-projection/snapshot.golden.json"),
).payload;
const inputs = decodeScenePresentations(
  JSON.stringify(JSON.parse(read("../../../worlds/fixture/reference/runtime.json")).presentations),
);
const wire = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const withIndex = (edit: (index: typeof rawIndex) => void) => {
  const copy = structuredClone(rawIndex);
  edit(copy);
  return copy;
};
const soundtrackPath = (media: string) =>
  rawIndex.assets["fixture-soundtrack"].renditions.find((r: { mediaType: string }) =>
    r.mediaType.startsWith(media),
  ).path;

const T0 = 10_000n;
const HALL = { frameId: "hall-frame", frameVersion: 1 };
/** The keeper walks 2.5 mm per ms from the origin to the food at x = 4000 mm, arriving at T0 + 1600. */
function projection(offsetMs: bigint, guest = false): SceneProjection {
  const t = T0 + offsetMs;
  const arrived = offsetMs >= 1600n;
  const x = ((arrived ? 1600n : offsetMs) * 5n) / 2n;
  const seek = { kind: "seek-food", targetObjectId: "food" };
  const world = [
    {
      objectId: "keeper",
      pose: { ...HALL, coordinates: [x, 2000n] },
      selectedAction: seek,
      movement: {
        status: arrived ? "completed" : "active",
        segment: { startTime: T0 },
        ...(arrived ? { endedAt: T0 + 1600n } : {}),
      },
    },
    { objectId: "food", pose: { ...HALL, coordinates: [4000n, 2000n] } },
    ...(guest
      ? [
          {
            objectId: "guest",
            pose: { ...HALL, coordinates: [0n, 2000n] },
            movement: { status: "completed", segment: { startTime: T0 }, endedAt: T0 + 450n },
          },
        ]
      : []),
  ];
  const audio = sceneAudio(
    { packId: "clockgrove.fixture-hall" },
    world as never,
    new Set(world.map((e) => e.objectId)) as never,
    inputs,
  );
  const [keeper] = golden.entities;
  return decodeSceneProjection(
    wire({
      ...golden,
      revision: t,
      simulationTime: t,
      audio,
      entities: world.map((e) => ({
        ...keeper,
        objectId: e.objectId,
        pose: { ...HALL, coordinates: e.pose.coordinates },
      })),
    }),
  );
}
/** The next projection as a client receives it: a patch off the runtime, decoded and applied. */
function viaPatch(previous: SceneProjection, next: SceneProjection): SceneProjection {
  const patch = decodeScenePatch(
    wire({
      fromRevision: previous.revision,
      toRevision: next.revision,
      operations: scenePatchOperations(next, previous),
      sourceEventIds: [],
      audienceHash: next.audienceHash,
    }),
  );
  return applyScenePatch(previous, patch);
}
/** The (moment, event, asset) list a client replaying `steps` in order hears. */
function heard(steps: SceneProjection[]) {
  const index = decodeAudioIndex(rawIndex);
  const lastPick = new Map<string, string>();
  return steps.flatMap((next, i) =>
    soundsBetween(steps[i - 1], next, index, lastPick).map((s) => [s.at, s.event, s.assetId]),
  );
}

interface Param {
  value: number;
  sets: number[];
  setTargetAtTime(value: number): void;
}
interface Fake {
  kind: string;
  targets: Fake[];
  connect(target: Fake): void;
  gain: Param;
  positionX: Param;
  positionY: Param;
  positionZ: Param;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  buffer?: { path: string };
  started?: number[];
  stopped: boolean;
  onended: (() => void) | null;
  start(...args: number[]): void;
  stop(): void;
}
const param = (): Param => ({
  value: 0,
  sets: [],
  setTargetAtTime(value) {
    this.sets.push(value);
  },
});

function rig(options: { index?: unknown; opus?: boolean; store?: Map<string, string> } = {}) {
  const nodes: Fake[] = [];
  const fetched: string[] = [];
  const paths = new Map<ArrayBuffer, string>();
  let contexts = 0;
  const make = (kind: string): Fake => {
    const node: Fake = {
      kind,
      targets: [],
      connect(target) {
        this.targets.push(target);
      },
      gain: param(),
      positionX: param(),
      positionY: param(),
      positionZ: param(),
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      stopped: false,
      onended: null,
      start(...args) {
        this.started = args;
      },
      stop() {
        this.stopped = true;
      },
    };
    nodes.push(node);
    return node;
  };
  const destination = make("destination");
  const context = {
    currentTime: 0,
    destination,
    listener: { positionX: param(), positionY: param(), positionZ: param() },
    createGain: () => make("gain"),
    createPanner: () => make("panner"),
    createBufferSource: () => make("source"),
    decodeAudioData: async (data: ArrayBuffer) => ({
      path: paths.get(data),
      duration: 0,
      length: 0,
      numberOfChannels: 1,
      sampleRate: 48000,
    }),
    resume: async () => {},
    close: async () => {},
  };
  const store = options.store ?? new Map<string, string>();
  const audio = new WorldAudio(decodeAudioIndex(options.index ?? rawIndex), {
    createContext: () => {
      contexts++;
      return context as unknown as AudioContext;
    },
    fetch: async (path) => {
      fetched.push(path);
      const bytes = new Uint8Array(readFileSync(new URL(`${reviewed}${path}`, import.meta.url)));
      paths.set(bytes.buffer, path);
      return bytes.buffer;
    },
    canPlayType: (media) => (options.opus === false && media.includes("opus") ? "" : "maybe"),
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
  });
  const kind = (k: string) => nodes.filter((n) => n.kind === k);
  const shots = () => kind("source").filter((n) => n.targets[0]?.kind === "panner");
  return {
    audio,
    fetched,
    store,
    destination,
    contexts: () => contexts,
    gains: () => kind("gain"),
    soundtrack: () => kind("source").find((n) => n.loop),
    shots,
    heardAssets: () => shots().map((s) => s.buffer?.path.split(".")[0]),
    at: (s: Fake) =>
      ["positionX", "positionY", "positionZ"].map((k) => s.targets[0]?.[k as "positionX"].value),
    finishClips: () => {
      for (const s of shots()) s.onended?.();
    },
  };
}

it("plays nothing before the first gesture and starts once on it", async () => {
  const r = rig();
  r.audio.present(projection(0n));
  r.audio.present(projection(500n));
  expect(r.contexts()).toBe(0);
  expect(r.audio.state).toEqual({ started: false, muted: false, droppedSounds: 0, voices: 0 });
  const target = new EventTarget();
  let starts: Promise<void> | undefined;
  let count = 0;
  attachFirstGesture(target, () => {
    count++;
    starts = r.audio.start();
  });
  target.dispatchEvent(new Event("pointerdown"));
  target.dispatchEvent(new Event("pointerdown"));
  await starts;
  expect(count).toBe(1);
  expect(r.contexts()).toBe(1);
  expect(r.shots()).toEqual([]);
});

it("loops the soundtrack from the rendition the browser decodes, padded for m4a", async () => {
  const opus = rig();
  opus.audio.present(projection(0n));
  await opus.audio.start();
  const [master, music, effects] = opus.gains();
  expect(opus.fetched[0]).toBe(soundtrackPath("audio/ogg"));
  expect(opus.soundtrack()).toMatchObject({
    loop: true,
    loopStart: 0.5,
    loopEnd: 2.5,
    started: [0, 0],
    targets: [music],
  });
  expect(master?.targets).toEqual([opus.destination]);
  expect(music?.targets).toEqual([master]);
  expect(effects?.targets).toEqual([master]);

  const pad = 1024 / 44100;
  const aac = rig({
    opus: false,
    index: withIndex((i) => {
      i.assets["fixture-soundtrack"].renditions[1].paddingStartFrames = 1024;
    }),
  });
  aac.audio.present(projection(0n));
  await aac.audio.start();
  expect(aac.fetched[0]).toBe(soundtrackPath("audio/mp4"));
  expect(aac.soundtrack()).toMatchObject({
    loopStart: 0.5 + pad,
    loopEnd: 2.5 + pad,
    started: [0, pad],
  });
});

it("plays footsteps on the 400 ms grid at the walker, then the eat sound once on arrival", async () => {
  const r = rig();
  const steps = [0n, 500n, 1300n, 1600n, 2000n].map((ms) => projection(ms));
  r.audio.present(steps[0] as SceneProjection);
  await r.audio.start();
  let received = steps[0] as SceneProjection;
  const counts: number[] = [];
  for (const next of steps.slice(1)) {
    received = viaPatch(received, next);
    expect(received).toEqual(next);
    r.audio.present(received);
    r.finishClips();
    counts.push(r.shots().length);
  }
  expect(counts).toEqual([1, 3, 4, 4]);
  const ids = r.heardAssets();
  expect(ids).toEqual(heard(steps).map(([, , asset]) => asset));
  expect(ids.slice(0, 3).every((id) => id?.startsWith("fixture-footstep-"))).toBe(true);
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids[1]).not.toBe(ids[2]);
  expect(ids[3]).toBe("fixture-eat");
  const [first, second, third, eat] = r.shots();
  expect(r.at(first as Fake)).toEqual([1.25, 0, -2]);
  expect(r.at(second as Fake)).toEqual([3.25, 0, -2]);
  expect(r.at(third as Fake)).toEqual([3.25, 0, -2]);
  expect(r.at(eat as Fake)).toEqual([4, 0, -2]);
  expect(first?.targets[0]?.targets).toEqual([r.gains()[2]]);
});

it("hears the same sounds however the committed projections are grouped", () => {
  const steps = [0n, 500n, 1300n, 1600n, 2000n].map((ms) => projection(ms));
  const [p0, , p2, , p4] = steps as SceneProjection[];
  const grouped = [p0 as SceneProjection, viaPatch(p0 as SceneProjection, p2 as SceneProjection)];
  grouped.push(viaPatch(grouped[1] as SceneProjection, p4 as SceneProjection));
  const all = heard(steps);
  expect(all.map(([at, event]) => [at, event])).toEqual([
    [T0 + 400n, "step"],
    [T0 + 800n, "step"],
    [T0 + 1200n, "step"],
    [T0 + 1600n, "eat"],
  ]);
  expect(heard(grouped)).toEqual(all);
});

it("drops or steals sounds over the voice budget and drops clips the memory budget left undecoded", async () => {
  const voices = rig({
    index: withIndex((i) => {
      i.tiers.low.voices = 2;
    }),
  });
  voices.audio.present(projection(0n, true));
  await voices.audio.start();
  voices.audio.present(projection(500n, true));
  expect(voices.audio.droppedSounds).toBe(1);
  expect(voices.at(voices.shots()[0] as Fake)).toEqual([0, 0, -2]);
  voices.audio.present(projection(1600n, true));
  const [guestStep, , eat] = [...voices.shots(), undefined, undefined];
  expect(voices.audio.droppedSounds).toBe(3);
  expect(guestStep?.stopped).toBe(true);
  expect(voices.heardAssets()).toEqual([voices.heardAssets()[0], "fixture-eat"]);
  expect(eat).toBeUndefined();
  expect(voices.audio.state.voices).toBe(2);

  const bytes = rig({
    index: withIndex((i) => {
      i.tiers.low.decodedBytes = 600_000;
    }),
  });
  bytes.audio.present(projection(0n));
  await bytes.audio.start();
  bytes.audio.present(projection(500n));
  bytes.audio.present(projection(1300n));
  const before = bytes.audio.droppedSounds;
  bytes.audio.present(projection(1600n));
  bytes.audio.present(projection(2000n));
  expect(bytes.audio.droppedSounds - before).toBe(1);
  expect(bytes.fetched.some((p) => p.startsWith("fixture-eat"))).toBe(false);
  expect(bytes.heardAssets()).not.toContain("fixture-eat");
});

it("mutes the master gain, remembers the choice and plays no one-shots while muted", async () => {
  const r = rig();
  r.audio.present(projection(0n));
  await r.audio.start();
  r.audio.setMuted(true);
  expect(r.gains()[0]?.gain.sets).toEqual([0]);
  expect(r.store.get(AUDIO_MUTED_KEY)).toBe("1");
  r.audio.present(projection(500n));
  r.audio.present(projection(1600n));
  expect(r.shots()).toEqual([]);
  expect(r.audio.state).toEqual({ started: true, muted: true, droppedSounds: 0, voices: 1 });

  const next = rig({ store: r.store });
  next.audio.present(projection(0n));
  await next.audio.start();
  expect(next.audio.muted).toBe(true);
  expect(next.gains()[0]?.gain.value).toBe(0);
});
