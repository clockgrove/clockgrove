// test-tier: 0
// test-seconds: 1.5
// test-claim: Photo descriptions and transcripts pass the engine card-number check before any model call and the personal-details judge after, with naming forbidden and evidence withheld; any hit or unjudged answer refuses the words.
import type { ShadowDecider, ShadowModelOutcome } from "@clockgrove/application";
import type { Describer, Transcriber } from "@clockgrove/media-factory/ports.js";
import {
  DESCRIBE_INSTRUCTIONS,
  hasClearWords,
  photoWords,
  soundWords,
} from "@clockgrove/media-factory/words.js";
import { describe, expect, it } from "vitest";

type PickRequest = Parameters<ShadowDecider["pick"]>[0];
const call = { model: "recorded", latencyMs: 4, costMicrousd: 30 };
const judged = (answers: Record<string, boolean>): ShadowModelOutcome => ({
  status: "completed",
  label: "allow_clean",
  confidence: 0.9,
  answers,
  ...call,
});
const recordedDecider = (outcome: ShadowModelOutcome) => {
  const requests: PickRequest[] = [];
  const decider: ShadowDecider = {
    pick: async (request) => {
      requests.push(request);
      return outcome;
    },
  };
  return { decider, requests };
};
const recordedDescriber = (text: string) => {
  const instructions: string[] = [];
  const describer: Describer = {
    describe: async (_jpeg, options) => {
      instructions.push(options.instructions);
      return { text, costMicrousd: 1200 };
    },
  };
  return { describer, instructions };
};
const recordedTranscriber = (text: string): Transcriber => ({
  transcribe: async () => ({ text, costMicrousd: 800 }),
});
const options = () => ({ signal: new AbortController().signal });
const jpeg = new Uint8Array([0xff, 0xd8, 0xff]);
const clean = "A red bicycle leans against a stone wall beside a pot of yellow flowers.";

describe("media words pass the engine's card-number and personal-details checks", () => {
  it("passes a clean description with its text and summed cost, judged with evidence withheld", async () => {
    const { describer, instructions } = recordedDescriber(clean);
    const { decider, requests } = recordedDecider(
      judged({ full_name: false, email: false, sexual_content: false, names_person: false }),
    );
    expect(await photoWords(jpeg, { describer, decider }, options())).toEqual({
      status: "clear",
      text: clean,
      costMicrousd: 1230,
    });
    expect(instructions).toEqual([DESCRIBE_INSTRUCTIONS]);
    expect(DESCRIBE_INSTRUCTIONS).toContain(
      "Never identify, name or guess who anyone is, their age, or anything personal about them.",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.withholdEvidence).toBe(true);
    expect(JSON.parse(requests[0]?.state ?? "")).toEqual({
      message: clean,
      world: { names: [], places: [] },
    });
    expect(Object.keys(requests[0]?.questions ?? {})).toEqual(
      expect.arrayContaining([
        "phone_number",
        "home_address",
        "email",
        "full_name",
        "password",
        "government_id",
        "sexual_content",
        "names_person",
      ]),
    );
  });

  it("refuses a description that names someone the engine's full-name question lets through", async () => {
    const { describer } = recordedDescriber(
      "Sam is standing by the window, a name badge on his coat.",
    );
    for (const [answers, category] of [
      [{ full_name: false, sexual_content: false, names_person: true }, "words"],
      [{ full_name: false, sexual_content: false }, "words"],
      [{ full_name: false, sexual_content: true, names_person: false }, "sexual-content"],
    ] as const) {
      const { decider } = recordedDecider(judged(answers));
      expect(await photoWords(jpeg, { describer, decider }, options())).toMatchObject({
        status: "refused",
        category,
      });
    }
  });

  it("refuses a recording with sexual content and no personal details, and reports each call's cost", async () => {
    const transcriber = recordedTranscriber("A whispered description of a sexual act.");
    for (const answers of [
      { full_name: false, sexual_content: true },
      { full_name: false, sexual_content: false, sexual_minors: true },
    ]) {
      const { decider, requests } = recordedDecider(judged(answers));
      const costs: (number | null)[] = [];
      const account = (cost: number | null) => void costs.push(cost);
      expect(
        await soundWords(new Uint8Array([1]), { transcriber, decider }, { ...options(), account }),
      ).toEqual({ status: "refused", category: "sexual-content", costMicrousd: 830 });
      expect(Object.keys(requests[0]?.questions ?? {})).not.toContain("names_person");
      expect(costs).toEqual([800, 30]);
    }
  });

  it("refuses a description holding a card number without any judge call", async () => {
    const { describer } = recordedDescriber("A receipt reads 4111 1111 1111 1111 on a café table.");
    const { decider, requests } = recordedDecider(judged({}));
    expect(await photoWords(jpeg, { describer, decider }, options())).toEqual({
      status: "refused",
      category: "words",
      costMicrousd: 1200,
    });
    expect(requests).toHaveLength(0);
  });

  it("refuses a transcript the judge finds a full name in", async () => {
    const { decider, requests } = recordedDecider(judged({ full_name: true }));
    const transcriber = recordedTranscriber("Hi, this is Morwenna Pryce calling about the boat.");
    expect(await soundWords(new Uint8Array([1]), { transcriber, decider }, options())).toEqual({
      status: "refused",
      category: "words",
      costMicrousd: 830,
    });
    expect(requests).toHaveLength(1);
  });

  it("refuses a description the judge could not answer", async () => {
    const { describer } = recordedDescriber(clean);
    const { decider } = recordedDecider({ status: "failed", code: "timeout", ...call });
    expect(await photoWords(jpeg, { describer, decider }, options())).toEqual({
      status: "refused",
      category: "words",
      costMicrousd: 1230,
    });
  });

  it("refuses a recording with no clear words, without a judge call", async () => {
    for (const text of ["", "   \n", "[music]", "(inaudible) ... [silence]", "♪ ♪"]) {
      const { decider, requests } = recordedDecider(judged({}));
      const transcriber = recordedTranscriber(text);
      expect(await soundWords(new Uint8Array([1]), { transcriber, decider }, options())).toEqual({
        status: "refused",
        category: "no-words",
        costMicrousd: 800,
      });
      expect(requests).toHaveLength(0);
    }
    expect(hasClearWords("[music] Meet me by the mill")).toBe(true);
    expect(hasClearWords("42")).toBe(true);
  });
});
