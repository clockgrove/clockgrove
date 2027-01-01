import { type ItemCheck, type Paid, Refused, within } from "./calls.js";
import type { UploadChecks } from "./checks.js";
import { blurBoxes, cleanPhoto, cleanSound, type SniffedType, sniffType } from "./clean.js";
import { type FilterStatus, filterPhoto, filterTranscript } from "./filters.js";
import type {
  Describer,
  MediaFilters,
  MediaKind,
  ShadowDecider,
  Transcriber,
  WorldMode,
} from "./ports.js";

export { type ItemCheck, type Paid, Refused, within } from "./calls.js";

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

export { MAX_BYTES } from "./ports.js";

const ACCEPTED_TYPES: Readonly<Record<MediaKind, readonly SniffedType[]>> = {
  photo: ["heic", "jpeg", "png", "webp"],
  sound: ["m4a"],
};
/** A filter's finding refuses with its own category; an unanswered question can't be checked. */
function filtered(status: FilterStatus): void {
  if (status === "unjudged") throw new Refused("check-failed");
  if (status !== "clear") throw new Refused(status);
}
export function validateType(kind: MediaKind, body: Uint8Array) {
  const type = sniffType(body);
  if (type === undefined || !ACCEPTED_TYPES[kind].includes(type))
    throw new Refused("unsupported-type");
}
export function checksFor(
  { classifier, describer, transcriber, decider }: UploadChecks,
  paid: Paid,
  sentByPlayer: (bytes: Uint8Array) => void,
  actualOnly = false,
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
          (outcome) =>
            outcome.costMicrousd ?? (actualOnly ? null : (outcome.reservedMicrousd ?? null)),
          "judge",
          (answer) => (answer.status === "failed" ? answer.code : undefined),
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
          "describe",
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
          "transcribe",
        ),
    });
    return { judge, describe, transcribe };
  }

  type Policy = { mode: WorldMode; filters: MediaFilters };
  async function photo(policy: Policy, held: Uint8Array, item: ItemCheck) {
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
      "classify",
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
    const open = policy.mode === "open";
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
    filtered(await within(signal, () => filterPhoto(findings, policy.filters, judge, { signal })));
    if (item.stopped) throw item.stopped;
    return { bytes: jpeg, words: words.text };
  }
  async function sound(policy: Policy, held: Uint8Array, item: ItemCheck) {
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
      await within(signal, () => filterTranscript(words.text, policy.filters, judge, { signal })),
    );
    if (item.stopped) throw item.stopped;
    return { bytes: clean.m4a, words: words.text, times: words.times };
  }
  return { photo, sound, budgeted };
}
