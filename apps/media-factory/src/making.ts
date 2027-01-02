import { type Paid, Refused } from "./calls.js";
import type {
  CostCeiling,
  LineCheck,
  MadeMedia,
  MakeAnswer,
  MakeKind,
  MakeRequest,
  Maker,
  Making,
  ReadRequest,
  SpeechLine,
  SpokenLine,
} from "./ports.js";
export interface PassHolder {
  readonly world: string;
  readonly holder: string;
}
export interface MakingJobs {
  readonly maxSpeechBytes?: Maker["maxSpeechBytes"];
  make(request: MakeRequest, options: { readonly signal: AbortSignal }): Promise<Making<MadeMedia>>;
  /** Has the maker's reader read a picture, as `make` reserves; by default a failed reading is read once more. */
  read<T>(
    request: ReadRequest<T>,
    options: { readonly signal: AbortSignal },
  ): Promise<Making<T | null>>;
  /**
   * Speaks a radio play's lines through the maker in one call, after reserving the speech route's
   * most per line from the owner's budget; as `make` for cancelling. `off` without speech set.
   */
  speak(
    lines: readonly SpeechLine[],
    options: { readonly signal: AbortSignal },
  ): Promise<Making<SpokenLine[]>>;
  /** Checks one spoken line against its words, as `make` reserves. */
  checkLine(
    line: SpokenLine,
    options: { readonly signal: AbortSignal },
  ): Promise<Making<LineCheck>>;
  /** Reserve a replacement reading and its check together. Only a pass returns audio. */
  reread(
    line: SpeechLine,
    options: { readonly signal: AbortSignal },
  ): Promise<Making<SpokenLine | null>>;
  makers():
    | { readonly painter?: string; readonly reader?: string; readonly speaks: boolean }
    | undefined;
  /** Counts one painting's check for the owner, per world and painter model. */
  countPainting(world: string, model: string, passed: boolean): void;
}

type Reread = { current: "speech" | "check" };
type Call = MakeKind | "read" | "speech" | "check" | Reread;

export function makingJobs(
  maker: Maker | undefined,
  paid: Paid,
  closing: () => boolean,
  playerMedia: (bytes: Uint8Array) => boolean,
  checking: Set<Promise<unknown>>,
  retryReading = true,
): Omit<MakingJobs, "makers" | "countPainting"> {
  const noop = () => undefined;
  function making<T>(
    call: Call,
    media: readonly Uint8Array[],
    signal: AbortSignal,
    work: (maker: Maker) => Promise<MakeAnswer<T>>,
    drop: (value: T) => void,
    calls = 1,
  ): Promise<Making<T>> {
    const answered = makeOnce(call, media, signal, work, drop, calls);
    checking.add(answered);
    void answered.finally(() => checking.delete(answered)).catch(noop);
    return answered;
  }

  async function makeOnce<T>(
    call: Call,
    media: readonly Uint8Array[],
    signal: AbortSignal,
    work: (maker: Maker) => Promise<MakeAnswer<T>>,
    drop: (value: T) => void,
    calls: number,
  ): Promise<Making<T>> {
    if (maker === undefined || closing()) return { ok: false, error: "off", costMicrousd: 0 };
    if ((call === "speech" || call === "check" || typeof call !== "string") && !maker.speaks)
      return { ok: false, error: "off", costMicrousd: 0 };
    if (signal.aborted) return { ok: false, error: "cancelled", costMicrousd: 0 };
    if (media.some(playerMedia)) return { ok: false, error: "player-media", costMicrousd: 0 };
    const ceiling: CostCeiling = {
      calls: typeof call !== "string" ? 2 : calls,
      billed: true,
      maxCostMicrousd: () =>
        typeof call !== "string"
          ? maker.maxCostMicrousd("speech") + maker.maxCostMicrousd("check")
          : maker.maxCostMicrousd(call) * calls,
    };
    try {
      const answer = await paid(
        { signal },
        ceiling,
        { bytes: media.reduce((sum, bytes) => sum + bytes.byteLength, 0) },
        () => work(maker),
        (late) => {
          // A result that lands after the caller cancelled is never handed on or kept.
          if (signal.aborted && late.ok) drop(late.value);
          return typeof late.costMicrousd === "number" ? late.costMicrousd : null;
        },
        call,
        (result) => (result.ok || result.error === "cap" ? undefined : result.error),
      );
      // The library's own forecast passed the route's most: no call went out.
      if (!signal.aborted)
        return !answer.ok && answer.error === "cap"
          ? { ok: false, error: "budget", costMicrousd: 0 }
          : answer;
      if (answer.ok) drop(answer.value);
      return { ok: false, error: "cancelled", costMicrousd: answer.costMicrousd };
    } catch (error) {
      if (signal.aborted) return { ok: false, error: "cancelled", costMicrousd: "unknown" };
      // A budget stop, or a reservation the ledger could not save: no call went out.
      if (error instanceof Refused) return { ok: false, error: "budget", costMicrousd: 0 };
      return { ok: false, error: "provider", costMicrousd: "unknown" };
    }
  }
  return {
    maxSpeechBytes: maker?.maxSpeechBytes?.bind(maker),
    make(request, { signal }) {
      return making(
        request.kind,
        (request.references ?? []).map((reference) => reference.bytes),
        signal,
        (chosen) => chosen.make(request, { signal }),
        (made) => made.bytes.fill(0),
      );
    },

    async read(request, { signal }) {
      const once = () =>
        making(
          "read",
          [request.picture.bytes],
          signal,
          (chosen) => chosen.read(request, { signal }),
          noop,
        );
      const first = await once();
      // A picture that fails its reading is read once more before anyone pays to paint it again.
      if (!retryReading || first.ok || first.error !== "output") return first;
      const second = await once();
      const costMicrousd =
        typeof first.costMicrousd === "number" && typeof second.costMicrousd === "number"
          ? first.costMicrousd + second.costMicrousd
          : "unknown";
      return { ...second, costMicrousd };
    },

    speak(lines, { signal }) {
      return making(
        "speech",
        [],
        signal,
        (chosen) => chosen.speak(lines, { signal }),
        (spoken) => {
          for (const line of spoken) line.bytes.fill(0);
        },
        lines.length,
      );
    },

    reread(line, { signal }) {
      // Both operations share one reservation. Attribute failures to the active one.
      const step: Reread = { current: "speech" };
      return making<SpokenLine | null>(
        step,
        [],
        signal,
        async (chosen) => {
          const speech = await chosen.speak([line], { signal });
          if (!speech.ok) return speech;
          const replacement = speech.value[0];
          if (!replacement || signal.aborted)
            return {
              ok: false,
              error: signal.aborted ? "aborted" : "output",
              costMicrousd: speech.costMicrousd,
            };
          step.current = "check";
          const check = await chosen.checkLine(replacement, { signal });
          const costMicrousd =
            typeof speech.costMicrousd === "number" && typeof check.costMicrousd === "number"
              ? speech.costMicrousd + check.costMicrousd
              : "unknown";
          if (!check.ok) return { ...check, costMicrousd };
          return { ok: true, value: check.value === "pass" ? replacement : null, costMicrousd };
        },
        (spoken) => spoken?.bytes.fill(0),
      );
    },

    checkLine(line, { signal }) {
      return making("check", [], signal, (chosen) => chosen.checkLine(line, { signal }), noop);
    },
  };
}
