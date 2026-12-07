import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";

const FILE = "apps/runtime/test/native-rule-parity.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "runs the rule-chain scenario natively",
  () => runNativeWorldOwnerProcess(FILE, "fixture"),
  150_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "matches the golden firings, command receipts and state with and without owner replacement",
  async () => {
    await withNativeParityOwner(
      async (owner) => {
        const runs = await nativeScenarioParity(owner, "rule-chain", { rules: true });
        expect(reportNativeParity(runs)).toEqual([]);
        expect(runs.map(({ run, restarts }) => [run, restarts])).toEqual([
          ["main", 1],
          ["uninterrupted", 0],
        ]);
        const [main] = runs;
        if (main?.firings === undefined) throw new Error("expected native firing evidence");
        expect(main.firings.actual).not.toBe("");
        expect(reportNativeParity([{ ...main, firings: { ...main.firings, actual: "" } }])).toEqual(
          ["fixture/rule-chain:main rule firings or their commands differ from the golden"],
        );
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
