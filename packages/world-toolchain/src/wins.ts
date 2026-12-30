import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { failed, type Outcome, usage } from "../../simulator/cli/envelope.js";
import type { Step } from "./play-actions.js";
import { playerState } from "./play-report.js";
import type { Position } from "./play-world.js";

/** What the acting player could tell had followed from one step. */
export interface Followed {
  place: string | null;
  carried: string[];
  points: string[];
  ending: string | null;
}

export interface Win {
  game: string;
  steps: { act: Step; followed: Followed }[];
}

export function followed(
  position: Position,
  player: number,
  points: string[],
  ending: string | undefined,
): Followed {
  const body = playerState(position)[player - 1];
  return {
    place: body?.spaceId ?? null,
    carried: [...(body?.held ?? [])].sort(),
    points: [...points].sort(),
    ending: ending ?? null,
  };
}

/** The first thing that did not follow as it did when the win was saved. */
export function changed(expected: Followed, actual: Followed) {
  for (const field of ["place", "carried", "points", "ending"] as const)
    if (!isDeepStrictEqual(expected[field], actual[field]))
      return { field, expected: expected[field], actual: actual[field] };
  return undefined;
}

const fileOf = (pack: string, name: string) => path.join(pack, "wins", `${name}.json`);

export const winName = (option: string, name: string): Outcome | undefined =>
  /^[A-Za-z0-9._-]+$/u.test(name)
    ? undefined
    : usage("MALFORMED_VALUE", option, "use letters, digits, '.', '_' and '-'");

export async function saveWin(pack: string, name: string, win: Win): Promise<Outcome | undefined> {
  const file = fileOf(pack, name);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(win, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    return failed({
      code: exists ? "WIN_EXISTS" : "WIN_NOT_SAVED",
      path: file,
      message: exists ? "A saved win is never replaced." : (error as Error).message,
    });
  }
  return undefined;
}

export async function readWin(pack: string, name: string): Promise<Win | undefined> {
  try {
    const win = JSON.parse(await readFile(fileOf(pack, name), "utf8"));
    const whole =
      typeof win?.game === "string" &&
      Array.isArray(win.steps) &&
      win.steps.every((step: Partial<Win["steps"][number]> | null) => step?.act && step.followed);
    return whole ? win : undefined;
  } catch {
    return undefined;
  }
}
