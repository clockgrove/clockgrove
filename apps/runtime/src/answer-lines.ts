import type { JournaledSource } from "@clockgrove/contracts";

export interface AnswerLine {
  readonly id: string;
  readonly actorId: string;
  readonly text: string;
  readonly sources: readonly (JournaledSource & { lines: readonly number[] })[];
  readonly plainReason?: string;
}

/** Resolve references only after the journal has assigned the earlier speech events their ids. */
export function answerFields(line: AnswerLine, previous: readonly string[]) {
  const { actorId, text, plainReason } = line;
  const sources = line.sources.map(({ lines, saidIn, ...source }) => {
    const ids = [...(saidIn ?? []), ...lines.map((at) => previous[at]!)];
    return { ...source, ...(ids.length && { saidIn: ids }) };
  });
  return { actorId, text, ...(sources.length && { sources }), ...(plainReason && { plainReason }) };
}
