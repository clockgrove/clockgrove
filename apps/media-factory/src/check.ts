import { anthropicDescriber } from "./adapters/anthropic.js";
import { rekognitionClassifier } from "./adapters/rekognition.js";
import { gatewayTranscriber } from "./adapters/transcription.js";
import { uploadJudge } from "./checks.js";
import { CleanError, EditedError } from "./clean.js";
import type { providerReporter } from "./diagnostics.js";
import { filterReport } from "./filter-examples.js";
import type { Header } from "./jobs.js";
import { refusal } from "./refusals.js";
import { billing, ConfigError, exactKeys, price, required } from "./settings.js";
import {
  checksFor,
  type ItemCheck,
  MAX_BYTES,
  type Paid,
  Refused,
  validateType,
} from "./upload.js";

function model(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new ConfigError(name);
  return value;
}
function providers(body: Header, failure: ReturnType<typeof providerReporter>) {
  const judge = exactKeys(body.judge, ["model", "input", "output"], "judge");
  const decider = uploadJudge(
    {
      apiKey: required("AI_GATEWAY_API_KEY"),
      model: model(judge.model, "judge.model"),
      priceUsdPerMTok: {
        input: price(judge.input, "judge.input"),
        output: price(judge.output, "judge.output"),
      },
    },
    "factory",
    (error) => failure("judge", error),
  );
  const unused = async (): Promise<never> => {
    throw new Error("Unused provider");
  };
  const classifier =
    body.kind === "photo"
      ? rekognitionClassifier({
          region: required("AWS_REGION"),
          credentials: {
            accessKeyId: required("AWS_ACCESS_KEY_ID"),
            secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
            ...(process.env.AWS_SESSION_TOKEN
              ? { sessionToken: process.env.AWS_SESSION_TOKEN }
              : {}),
          },
        })
      : { classify: unused };
  const describe =
    body.kind === "photo"
      ? exactKeys(
          body.describe,
          ["model", "inputMicrousdPerToken", "outputMicrousdPerToken"],
          "describe",
        )
      : undefined;
  const describer = describe
    ? anthropicDescriber({
        apiKey: required("ANTHROPIC_API_KEY"),
        model: model(describe.model, "describe.model"),
        inputMicrousdPerToken: price(
          describe.inputMicrousdPerToken,
          "describe.inputMicrousdPerToken",
        ),
        outputMicrousdPerToken: price(
          describe.outputMicrousdPerToken,
          "describe.outputMicrousdPerToken",
        ),
      })
    : { describe: unused };
  const transcriber =
    body.kind === "sound"
      ? gatewayTranscriber({
          apiKey: required("AI_GATEWAY_API_KEY"),
          model: model(body.transcribe, "transcribe"),
          billing: billing(JSON.stringify(body.billing), "billing"),
        })
      : { transcribe: unused };
  return { classifier, describer, transcriber, decider };
}

export async function check(
  body: Header,
  file: Uint8Array,
  paid: Paid,
  failure: ReturnType<typeof providerReporter>,
) {
  const { kind, mode, keep } = body;
  if (kind !== "photo" && kind !== "sound" && kind !== "filters") throw new ConfigError("kind");
  if (kind === "photo" && body.allowUnmatchedPhotos !== true) return refusal("photos-off");
  // Same deadline as the existing upload path.
  const item: ItemCheck = { signal: AbortSignal.timeout(60_000) };
  try {
    if (kind === "filters") {
      if (file.length) throw new ConfigError("file");
      const { judge } = checksFor(providers(body, failure), paid, () => {}, true).budgeted(item);
      const report = await filterReport(judge);
      if (item.stopped) throw item.stopped;
      return { report };
    }
    if (mode !== "open" && mode !== "invited") throw new ConfigError("mode");
    if (keep !== "file" && keep !== "words") throw new ConfigError("keep");
    const { violence, hate, words } = exactKeys(
      body.filters,
      ["violence", "hate", "words"],
      "filters",
    );
    if (
      typeof violence !== "boolean" ||
      typeof hate !== "boolean" ||
      !(
        words === null ||
        (Array.isArray(words) &&
          words.length > 0 &&
          words.every((w) => typeof w === "string" && w.trim()))
      )
    )
      throw new ConfigError("filters");
    if (file.length > MAX_BYTES[kind]) return refusal("too-large");
    validateType(kind, file);
    if (body.preview === true && body.limitMicrousd === 0) return refusal("budget");
    const checks = checksFor(providers(body, failure), paid, () => {}, true);
    const { bytes, ...result } = await checks[kind](
      { mode, filters: { violence, hate, words } },
      file,
      item,
    );
    return {
      status: "passed",
      ...result,
      ...(keep === "file" ? { bytes, type: kind === "photo" ? "image/jpeg" : "audio/mp4" } : {}),
    };
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    return refusal(
      error instanceof Refused
        ? error.category
        : item.signal.aborted
          ? "timeout"
          : error instanceof EditedError
            ? "edited"
            : error instanceof CleanError
              ? "unsupported-type"
              : "check-failed",
    );
  }
}
