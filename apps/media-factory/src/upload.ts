import type { UploadChecks } from "./checks.js";
import { blurBoxes, cleanPhoto, cleanSound, type SniffedType, sniffType } from "./clean.js";
import { type FilterStatus, filterPhoto, filterTranscript } from "./filters.js";
import type {
  CallSize,
  CostCeiling,
  Describer,
  MediaFilters,
  MediaKind,
  ShadowDecider,
  Transcriber,
  WorldMode,
} from "./ports.js";
import type { RefusalCategory } from "./refusals.js";
import { photoWords, screenText, soundWords } from "./words.js";
/** A face or plate an open world can blur: four finite numbers, a real size, part in the picture. */
export function placeable(box: { left: number; top: number; width: number; height: number }) {
  const { left, top, width, height } = box;
  return (
    [left, top, width, height].every(Number.isFinite) &&
    width > 0 &&
    height > 0 &&
    left < 1 &&
    top < 1 &&
    left + width > 0 &&
    top + height > 0
  );
}

/** Decision: an iPhone 48 MP HEIC is under 25 MB, a 5-minute voice memo under 10 MB. */
export const MAX_BYTES: Readonly<Record<MediaKind, number>> = {
  photo: 25 * 1024 * 1024,
  sound: 10 * 1024 * 1024,
};
const ACCEPTED_TYPES: Readonly<Record<MediaKind, readonly SniffedType[]>> = {
  photo: ["heic", "jpeg", "png", "webp"],
  sound: ["m4a"],
};
/** A check said no; the desk answers with this category and, unless it can't be appealed, a token. */
export class Refused extends Error {
  constructor(readonly category: RefusalCategory) {
    super(category);
  }
}

/** A filter's finding refuses with its own category; an unanswered question can't be checked. */
function filtered(status: FilterStatus): void {
  if (status === "unjudged") throw new Refused("check-failed");
  if (status !== "clear") throw new Refused(status);
}
/** Rejects when the signal aborts, even if the work never settles. */
export function within<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}
/** A check's deadline and any budget stop it met. */
export interface ItemCheck {
  readonly signal: AbortSignal;
  /** A budget stop or an adapter with no stated maximum, met inside a check that hides throws. */
  stopped?: Refused;
}

export type Paid = <T>(
  item: ItemCheck,
  adapter: CostCeiling,
  size: CallSize,
  work: () => Promise<T>,
  cost: (result: T) => number | null,
) => Promise<T>;
export function validateType(kind: MediaKind, body: Uint8Array) {
  const type = sniffType(body);
  if (type === undefined || !ACCEPTED_TYPES[kind].includes(type))
    throw new Refused("unsupported-type");
}
export function checksFor(
  { classifier, describer, transcriber, decider }: UploadChecks,
  paid: Paid,
  sentByPlayer: (bytes: Uint8Array) => void,
) {
  /** The item's own adapters: every call reserves from the budget and stops at the deadline. */
  function budgeted(item: ItemCheck) {
    const judge: ShadowDecider = {
      pick: (request) =>
        paid(
          item,
          decider,
          { bytes: new TextEncoder().encode(request.state).byteLength },
          () => decider.pick(request),
          (outcome) => outcome.costMicrousd ?? null,
        ),
    };
    const describe: Describer = {
      describe: (jpeg, options) =>
        paid(
          item,
          describer,
          { bytes: jpeg.byteLength },
          () => describer.describe(jpeg, options),
          (result) => result.costMicrousd,
        ),
    };
    const transcribe = (durationS: number): Transcriber => ({
      transcribe: (m4a, options) =>
        paid(
          item,
          transcriber,
          { bytes: m4a.byteLength, durationS },
          () => transcriber.transcribe(m4a, options),
          (result) => result.costMicrousd,
        ),
    });
    return { judge, describe, transcribe };
  }

  type Policy = { mode: WorldMode; filters: MediaFilters };
  async function photo(ticket: Policy, held: Uint8Array, item: ItemCheck) {
    const { signal } = item;
    const options = { signal };
    const { judge, describe } = budgeted(item);
    const clean = await within(signal, () => cleanPhoto(held));
    sentByPlayer(clean.jpeg);
    const classified = await paid(
      item,
      classifier,
      { bytes: clean.jpeg.byteLength },
      () => classifier.classify(clean.jpeg, options),
      (result) => result.costMicrousd,
    );
    const { findings } = classified;
    if (findings.sexualContent) throw new Refused("sexual-content");
    if (findings.bankCard) throw new Refused("bank-card");
    if (findings.idDocument) throw new Refused("id-document");
    if (findings.text.length > 0) {
      const screen = await within(signal, () => screenText(findings.text, judge, { signal }));
      if (item.stopped) throw item.stopped;
      if (screen.status !== "clear") throw new Refused("personal-text");
    }
    const open = ticket.mode === "open";
    if (findings.child && open) throw new Refused("child");
    const boxes = [...findings.faces, ...findings.plates];
    // An open world blurs every face and plate, so each must have a place in the picture: four
    // finite numbers, a real size, and some part inside. A box partly outside is cut to the picture.
    if (open && !boxes.every(placeable)) throw new Refused("check-failed");
    const jpeg =
      open && boxes.length > 0
        ? await within(signal, () => blurBoxes(clean.jpeg, boxes))
        : clean.jpeg;
    const words = await within(signal, () =>
      photoWords(jpeg, { describer: describe, decider: judge }, { signal }),
    );
    if (item.stopped) throw item.stopped;
    if (words.status === "refused") throw new Refused(words.category);
    // The author's filters run only once every fixed check has passed.
    filtered(await within(signal, () => filterPhoto(findings, ticket.filters, judge, { signal })));
    if (item.stopped) throw item.stopped;
    return { bytes: jpeg, words: words.text };
  }
  async function sound(ticket: Policy, held: Uint8Array, item: ItemCheck) {
    const { signal } = item;
    const { judge, transcribe } = budgeted(item);
    const clean = await within(signal, () => cleanSound(held));
    sentByPlayer(clean.m4a);
    const words = await within(signal, () =>
      soundWords(
        clean.m4a,
        { transcriber: transcribe(clean.durationS), decider: judge },
        { signal },
      ),
    );
    if (item.stopped) throw item.stopped;
    if (words.status === "refused") throw new Refused(words.category);
    filtered(
      await within(signal, () => filterTranscript(words.text, ticket.filters, judge, { signal })),
    );
    if (item.stopped) throw item.stopped;
    return { bytes: clean.m4a, words: words.text, times: words.times };
  }
  return { photo, sound, budgeted };
}
