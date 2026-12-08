import { it } from "vitest";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/field-guide.journey.postgres.test.ts";
const title = "an elder earns and revises a private rain guide from her own shelter observations";
it.skipIf(isNativeWorldOwnerChild())(
  title,
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "preserves the elder's first edition after contradictory shelter evidence",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await earnElderGuideEditions(owner);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
