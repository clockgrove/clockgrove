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
    expect(
      result.journal.flatMap((entry: { plans: { receipts: number }[] }) =>
        entry.plans.map(({ receipts }) => receipts),
      ),
    ).toEqual([17, 12, 10, 37, 171, 133, 76, 76, 22, 139, 334, 334, 7, 9, 4]);
    expect(
      result.journal.map((entry: { scenario: string; plans: { kernelCalls: number }[] }) => [
        entry.scenario,
        ...entry.plans.map((plan) => plan.kernelCalls),
      ]),
    ).toEqual([
      ["favorite-snack-house", 17],
      ["rain-shelter-comfort", 12, 10],
      ["food-decay-and-conservation", 36],
      ["cedar-growth", 171, 133],
      ["birth-and-parentage", 76, 76],
      ["social-learning", 22],
      ["death-and-successor", 139],
      ["months-fast-forward", 334, 334],
      ["differential-perception", 7],
      ["mirror-room-traces", 9],
      ["weathered-rock", 4],
    ]);
  },
  20 * 60_000,
);
