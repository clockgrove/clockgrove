import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it(
  "checks Worker and Journal goldens together without certifying a local run",
  async () => {
    const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
    const candidate = "a".repeat(40);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { wave8Products } from "./scripts/ci/wave8-products.mjs";
    console.log(JSON.stringify(await wave8Products({ candidate: "${candidate}", deploy: null })));
  `,
      ],
      { cwd: path.resolve(import.meta.dirname, "../../.."), env },
    );
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    expect(result).toMatchObject({
      name: "scenarios",
      candidate,
      deploy: null,
      status: "hosted only",
      assertions: 195,
    });
    expect(result.journal.map((entry: { scenario: string }) => entry.scenario)).toEqual([
      "favorite-snack-house",
      "rain-shelter-comfort",
      "food-decay-and-conservation",
      "cedar-growth",
      "birth-and-parentage",
      "social-learning",
      "death-and-successor",
      "months-fast-forward",
      "differential-perception",
      "mirror-room-traces",
      "weathered-rock",
    ]);
  },
  20 * 60_000,
);
