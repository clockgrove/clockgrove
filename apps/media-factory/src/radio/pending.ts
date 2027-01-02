import { createHash, randomUUID } from "node:crypto";
import type { PassHolder } from "../making.js";
import { type Played, RADIO_DEADLINE_MS, type Radio } from "./play.js";

interface Pending extends PassHolder {
  readonly key: string;
  result?: Played;
}

// Decision: allow one more rendering interval to collect. Bound even abandoned requests
// and coalesce repeats while the ordinary radio shelf is still being populated.
const MAX_PENDING = 64;
export function pendingRadio() {
  const jobs = new Map<string, Pending>();
  const answer = (clip: string, job: Pending) =>
    job.result ? { status: 200, body: job.result } : { status: 202, body: { clip } };
  return {
    collect(owner: PassHolder, clip: string) {
      const job = jobs.get(clip);
      return job && job.world === owner.world && job.holder === owner.holder
        ? answer(clip, job)
        : { status: 404, body: { error: "not-found" } };
    },
    async start(radio: Radio, owner: PassHolder, turn: Parameters<Radio["play"]>[1]) {
      const key = createHash("sha256")
        .update(JSON.stringify([owner.world, owner.holder, turn]))
        .digest("hex");
      for (const [clip, job] of jobs) if (job.key === key) return answer(clip, job);
      if (jobs.size >= MAX_PENDING) return { status: 503, body: { error: "busy" } };
      const clip = randomUUID();
      const job: Pending = { ...owner, key };
      jobs.set(clip, job);
      const failed: Played = { sent: false, why: "failed", words: [] };
      const deadline = AbortSignal.timeout(RADIO_DEADLINE_MS);
      deadline.addEventListener("abort", () => {
        job.result ??= failed;
      });
      setTimeout(() => jobs.delete(clip), 2 * RADIO_DEADLINE_MS).unref();
      // The factory owns the work after admission. A closed submission is not a cancellation.
      void radio.play(owner, turn, deadline).then(
        (made) => {
          job.result ??= typeof made === "string" ? failed : made;
        },
        () => {
          job.result ??= failed;
        },
      );
      // Immediate refusals and quiet turns settle without any rendering wait.
      await Promise.resolve();
      if (job.result) jobs.delete(clip);
      return answer(clip, job);
    },
  };
}
