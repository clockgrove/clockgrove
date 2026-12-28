import { string } from "@clockgrove/contracts/client";
import { choice, fieldsAt } from "./decode.js";

export const audio = fieldsAt("turn")({
  type: choice("audio"),
  mimeType: choice("audio/mpeg"),
  data: string,
});

/** A half hour away starts a fresh visit. Each instance follows one player. */
export const RETURN_AFTER_MS = 30 * 60_000;
export class SoundVisits {
  #last?: number;
  constructor(private readonly options: { now?: () => number; returnAfterMs?: number } = {}) {}
  /** Call once per message, including explicit requests, before choosing a turn's forms. */
  returning() {
    const now = (this.options.now ?? Date.now)();
    const previous = this.#last;
    this.#last = now;
    return (
      previous === undefined || now - previous >= (this.options.returnAfterMs ?? RETURN_AFTER_MS)
    );
  }
}
