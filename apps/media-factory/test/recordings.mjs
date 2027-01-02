import wavefile from "wavefile";
import { localMixer as mixer, assetgroveMaker as real } from "../src/adapters/assetgrove.ts";
import { art, file } from "./fixture.mjs";

export const radioMixes = [];

export function localMixer() {
  const real = mixer();
  return {
    ...real,
    mix(parts, files, o) {
      if (scenario === "lighthouse") radioMixes.push(...parts);
      return real.mix(parts, files, o);
    },
  };
}

const { base, scenarios } = JSON.parse(file("recorded-answers.json"));
const scenario = process.env.RECORDING;
const recorded = { ...base, ...scenarios[scenario] };
function called(name) {
  console.error("CALL " + name);
}
export function rekognitionClassifier() {
  return {
    maxCostMicrousd: () => 1000,
    async classify() {
      called("classify");
      return { findings: recorded.findings, costMicrousd: recorded.classifyCostMicrousd };
    },
  };
}
export function anthropicDescriber() {
  return {
    maxCostMicrousd: () => 1500,
    async describe() {
      called("describe");
      return recorded.describe;
    },
  };
}
export function gatewayTranscriber() {
  return {
    maxCostMicrousd: () => 800,
    async transcribe() {
      called("transcribe");
      return recorded.transcribe;
    },
  };
}
export function uploadJudge() {
  return {
    maxCostMicrousd: () => 30,
    async pick() {
      called("judge");
      return {
        ...recorded.judge,
        ...(scenario === "unbilled" ? { costMicrousd: null, reservedMicrousd: 30 } : {}),
        answers: { ...recorded.judge.answers, violence: false, hate: false },
      };
    },
  };
}
export function assetgroveMaker(config) {
  if (scenario === "lighthouse")
    art.readings.lighthouse = JSON.stringify({
      light: "daylight",
      pieces: [
        ["place", "Lighthouse hall", ["It is day. The light is bright."]],
        ["way", "north"],
        ["way", "east"],
        ["person", "Keeper"],
        ["person", "Pilot"],
        ["thing", "Lamp"],
        ["thing", "Larder", ["There is some left."]],
      ].map(([kind, words, states]) => ({ kind, words, states })),
    });
  const queue =
    scenario === "lighthouse"
      ? ["board", "lighthouse"]
      : scenario === "skip"
        ? ["cave"]
        : ["board", scenario === "wrong" ? "caveMisread" : "cave", "cave"];
  const comparisons = JSON.parse(process.env.COMPARISONS ?? "{}");
  const durations = JSON.parse(process.env.DURATIONS ?? "[]");
  const readings = process.env.READINGS && JSON.parse(process.env.READINGS);
  return real({
    ...config,
    provider: async (call) => {
      called(call.operation ?? call.kind);
      const requestId = "recording";
      if (scenario === "lost") throw new Error("lost response");
      if (call.kind === "vision") {
        if (scenario === "prompts") console.error("PROMPT " + JSON.stringify(call.prompt));
        return {
          requestId,
          costUsd: 0.002,
          text: readings ? (readings.shift() ?? "null") : art.readings[queue.shift()],
        };
      }
      if (call.kind === "transcribe") {
        const script = JSON.parse(call.prompt.split("<script>")[1].split("</script>")[0]);
        const comparison = Object.hasOwn(comparisons, script)
          ? comparisons[script].shift()
          : undefined;
        if (process.env.COMPARISONS)
          console.error(
            "CHECK " +
              JSON.stringify([
                script,
                call.references[0].mediaType,
                call.references[0].bytes.length,
              ]),
          );
        return {
          requestId,
          costUsd: 0.0002,
          text: JSON.stringify(comparison ?? { heard: script, right: true, why: "" }),
        };
      }
      if (call.kind === "speech" || (scenario === "lighthouse" && call.kind !== "image")) {
        if (process.env.COMPARISONS) console.error("VOICE " + JSON.stringify(call.prompt));
        const wav = new wavefile.WaveFile();
        wav.fromScratch(
          1,
          24000,
          "32f",
          Float32Array.from(
            { length: 24000 * (durations.shift() ?? 1) },
            (_, i) => Math.sin(i / 10) * (0.5 + 0.4 * Math.sin(i / 900)),
          ),
        );
        return {
          requestId,
          costUsd: 0.001,
          media: { mediaType: "audio/wav", bytes: wav.toBuffer() },
        };
      }
      return {
        requestId,
        costUsd: 0.04,
        media: { mediaType: "image/png", bytes: Buffer.from(art.painting.media.base64, "base64") },
      };
    },
  });
}
