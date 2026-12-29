import type { PrivateGameAnswer as Answer } from "@clockgrove/client";
import { DeskFixture } from "./desk-request.js";

type Clip = { audio: string; type: string; transcript: { words: string }[] };
export class MediaDeskSounds extends DeskFixture {
  last?: number;
  message(
    answer: Answer,
    before?: Answer,
    { asked = false } = {},
  ): { answer: Answer; clip: Promise<Clip | null> } {
    const at = (this.options.now ?? Date.now)();
    const due = asked || this.last === undefined || at - this.last >= 30 * 60000;
    this.last = at;
    const body = this.body(answer, before);
    return { answer, clip: due ? this.read(body) : Promise.resolve(null) };
  }
  clip(answer: Answer) {
    return this.read({ answer });
  }
  async read(body: object) {
    const clip = await this.post<Clip>("sounds", "ambient_sound", body);
    return clip?.audio ? clip : null;
  }
}
