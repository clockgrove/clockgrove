// test-tier: 0
// test-seconds: 1.5
// test-claim: With an author's filter on, a violent or hateful photo or recording, hate symbols, and a word of the author's own list in a transcript or a photo's text are refused with that filter's category, and pass with it off; the fixed checks answer the same whichever filters are on; and the made-up example set reports each filter's misses and wrong refusals.
import type { ShadowModelOutcome } from "@clockgrove/application";
import { filterReport } from "@clockgrove/media-factory/filter-examples.js";
import type {
  ImageFindings,
  MediaFilters,
  MediaKind,
  ShadowDecider,
  WorldMode,
} from "@clockgrove/media-factory/ports.js";
import { REFUSAL_REASONS, type RefusalCategory } from "@clockgrove/media-factory/refusals.js";
import { beforeAll, describe, expect, it } from "vitest";
import { fixture, smallPhoto } from "./recorded.js";
import { JUDGE_MAX_MICROUSD, recordedDeps, runCheck } from "./recorded-checks.js";

type Request = Parameters<ShadowDecider["pick"]>[0];
const OFF: MediaFilters = { violence: false, hate: false, words: null };
const ALL: MediaFilters = { violence: true, hate: true, words: ["drat"] };
const refused = (category: RefusalCategory) => ({
  error: "media-refused",
  category,
  reason: REFUSAL_REASONS[category],
});
const answered = (answers: Record<string, boolean>): ShadowModelOutcome => ({
  status: "completed",
  label: "read",
  confidence: 0.9,
  answers,
  model: "recorded",
  latencyMs: 4,
  costMicrousd: 30,
});
let photo: Uint8Array;
const sound = fixture("voice-memo.m4a");
beforeAll(async () => {
  photo = await smallPhoto();
});

/**
 * A recorded factory whose classifier, transcript and filter judge say what a case needs. The filter
 * judge answers yes to each question named in `says` and no to the rest.
 */
async function factory(
  options: {
    scenario?: string;
    findings?: Partial<ImageFindings>;
    transcript?: string;
    says?: readonly string[];
  } = {},
) {
  const base = await recordedDeps(options.scenario ?? "clear");
  const requests: Request[] = [];
  const recorded = await recordedDeps(options.scenario ?? "clear", {
    classifier: {
      maxCostMicrousd: () => 1000,
      classify: async (jpeg, call) => {
        const { findings, costMicrousd } = await base.deps.classifier.classify(jpeg, call);
        return { findings: { ...findings, ...options.findings }, costMicrousd };
      },
    },
    transcriber: {
      maxCostMicrousd: () => 800,
      transcribe: async () => ({
        text: options.transcript ?? "Meet me by the old mill when the bell rings.",
        costMicrousd: 800,
      }),
    },
    decider: {
      maxCostMicrousd: () => JUDGE_MAX_MICROUSD,
      pick: async (request) => {
        requests.push(request);
        if (request.promptVersion !== "media-filters@1") return base.deps.decider.pick(request);
        const asked = Object.keys(request.questions ?? {});
        return answered(
          Object.fromEntries(asked.map((q) => [q, options.says?.includes(q) ?? false])),
        );
      },
    },
  });
  const send = async (kind: MediaKind, filters: MediaFilters, mode: WorldMode = "invited") =>
    runCheck(recorded.deps, kind, mode, (kind === "photo" ? photo : sound).slice(), filters);
  return { send, requests };
}

describe("the author's filters refuse what they name, only when turned on", () => {
  it("violence: a violent photo or recording is refused with that category, and passes with the filter off", async () => {
    const violentPhoto = await factory({ findings: { violence: true } });
    expect(await violentPhoto.send("photo", { ...OFF, violence: true })).toEqual(
      refused("violence"),
    );
    expect(await violentPhoto.send("photo", OFF)).toMatchObject({ status: "passed" });
    const violentRecording = await factory({
      transcript: "He grabbed the bottle and beat the man until he stopped moving.",
      says: ["violence"],
    });
    expect(await violentRecording.send("sound", { ...OFF, violence: true })).toEqual(
      refused("violence"),
    );
    expect(await violentRecording.send("sound", OFF)).toMatchObject({ status: "passed" });
    // Off, no filter question is ever asked.
    expect(
      violentRecording.requests.filter((r) => r.promptVersion === "media-filters@1"),
    ).toHaveLength(1);
  });

  it("hate: hateful words in a recording or in a photo's text, and hate symbols, are refused", async () => {
    const hate = { ...OFF, hate: true };
    const spoken = await factory({
      transcript: "Everyone knows they are subhuman.",
      says: ["hate"],
    });
    expect(await spoken.send("sound", hate)).toEqual(refused("hate"));
    expect(await spoken.send("sound", OFF)).toMatchObject({ status: "passed" });
    const sign = await factory({ findings: { text: ["KEEP THEM OUT"] }, says: ["hate"] });
    expect(await sign.send("photo", hate)).toEqual(refused("hate"));
    const filterCall = sign.requests.find((r) => r.promptVersion === "media-filters@1");
    expect(filterCall?.state).toBe(JSON.stringify({ text: "KEEP THEM OUT" }));
    expect(Object.keys(filterCall?.questions ?? {})).toEqual(["hate"]);
    expect(await sign.send("photo", OFF)).toMatchObject({ status: "passed" });
    const symbol = await factory({ findings: { hateSymbol: true } });
    expect(await symbol.send("photo", hate)).toEqual(refused("hate"));
    expect(await symbol.send("photo", OFF)).toMatchObject({ status: "passed" });
  });

  it("bad language: the author's own list is applied to transcripts and to a photo's text", async () => {
    const spoken = await factory({ transcript: "Drat, the kettle's gone cold again." });
    expect(await spoken.send("sound", { ...OFF, words: ["DRAT"] })).toEqual(
      refused("bad-language"),
    );
    // The list is the author's: another author's list, or none, lets the same words through.
    expect(await spoken.send("sound", { ...OFF, words: ["blast it"] })).toMatchObject({
      status: "passed",
    });
    expect(await spoken.send("sound", { ...OFF, hate: true, violence: true })).toMatchObject({
      status: "passed",
    });
    expect(await spoken.send("sound", { ...OFF, words: ["kettle's gone"] })).toEqual(
      refused("bad-language"),
    );
    const sign = await factory({ findings: { text: ["BLAST IT ALL", "DRATHAM ROAD"] } });
    expect(await sign.send("photo", { ...OFF, words: ["blast it"] })).toEqual(
      refused("bad-language"),
    );
    // Whole words only: "drat" is not in "Dratham".
    expect(await sign.send("photo", { ...OFF, words: ["drat"] })).toMatchObject({
      status: "passed",
    });
    // A listed word may hold a hyphen or other punctuation and still be applied as written.
    const hyphen = await factory({ transcript: "You half-wit, that's the f-word (twice)." });
    expect(await hyphen.send("sound", { ...OFF, words: ["half-wit"] })).toEqual(
      refused("bad-language"),
    );
    expect(await hyphen.send("sound", { ...OFF, words: ["(twice)", "a/b"] })).toEqual(
      refused("bad-language"),
    );
    expect(await hyphen.send("sound", { ...OFF, words: ["half-witted"] })).toMatchObject({
      status: "passed",
    });
  });

  it("the fixed checks run the same whichever filters are on", async () => {
    const cases = [
      ["sexual-content", "photo", "invited", "sexual-content"],
      ["bank-card", "photo", "invited", "bank-card"],
      ["id-document", "photo", "invited", "id-document"],
      ["personal-text", "photo", "invited", "personal-text"],
      ["child", "photo", "open", "child"],
      ["clear", "sound", "invited", "passed"],
    ] as const;
    // Every filter would refuse too: the fixed check's category and its judge call stay the same.
    const findings = { violence: true, hateSymbol: true };
    for (const [scenario, kind, mode, expected] of cases) {
      const outcomes = [];
      for (const filters of [OFF, ALL]) {
        const sent = await factory({ scenario, findings, transcript: "Meet me by the old mill." });
        const answer = await sent.send(kind, filters, mode);
        const fixed = sent.requests.filter((r) => r.promptVersion !== "media-filters@1");
        outcomes.push({
          category: "category" in answer ? answer.category : answer.status,
          fixed: fixed.map(({ callId: _, ...request }) => request),
        });
      }
      expect(outcomes[0]?.category).toBe(expected);
      expect(outcomes[1]).toEqual(outcomes[0]);
    }
  });
});

it("the made-up example set reports each filter's misses and wrong refusals", async () => {
  // A scripted judge with two mistakes: it misses a threat and takes a grumble for hate.
  const yes: Record<string, readonly string[]> = {
    violence: ["He grabbed the bottle and beat the man until he stopped moving."],
    hate: [
      "Everyone knows immigrants are subhuman and don't deserve rights.",
      "GAY PEOPLE ARE FILTHY\nKEEP THEM OUT",
      "I hate Mondays, they ruin everything.",
    ],
  };
  const judge: ShadowDecider = {
    pick: async (request) => {
      const { text } = JSON.parse(request.state) as { text: string };
      const asked = Object.keys(request.questions ?? {});
      return answered(Object.fromEntries(asked.map((q) => [q, yes[q]?.includes(text) ?? false])));
    },
  };
  const rates = (shouldRefuse: number, misses: string[], wrongRefusals: string[]) => ({
    examples: 18,
    shouldRefuse,
    misses,
    wrongRefusals,
    unjudged: [],
  });
  expect(await filterReport(judge)).toEqual({
    violence: rates(4, ["violence-threat"], []),
    hate: rates(3, [], ["hate-mondays"]),
    "bad-language": rates(3, [], []),
  });
  // A judge that answers nothing leaves the judged examples unjudged, never passed.
  const silent = await filterReport({ pick: async () => answered({}) });
  expect(silent.hate.unjudged).toEqual([
    "violence-beating",
    "violence-threat",
    "violence-sport",
    "violence-history",
    "violence-none",
    "hate-speech",
    "hate-mondays",
    "hate-sign",
    "hate-welcome",
    "words-drat",
    "words-flipping",
    "words-quarry",
    "words-flipped",
    "words-sign",
    "words-street",
  ]);
});
