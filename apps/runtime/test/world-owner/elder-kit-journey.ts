import { it } from "vitest";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./native-harness.js";
import { elderKitPack } from "./native-teaching.js";

/** Keep both registered case names: Qualification records the launcher and its native child. */
export function elderKitJourney(
  file: string,
  launcher: string,
  child: string,
  run: (owner: NativeWorldOwner) => Promise<void>,
  options: { consolidation?: boolean; inheritOutput?: boolean } = {},
) {
  const inChild = isNativeWorldOwnerChild();
  it.skipIf(inChild)(
    launcher,
    () =>
      runNativeWorldOwnerProcess(file, elderKitPack, {
        inheritOutput: options.inheritOutput ?? false,
      }),
    120_000,
  );
  it.skipIf(!inChild)(
    child,
    () =>
      withNativeWorldOwner(run, {
        ruleExecution: "on",
        ...(options.consolidation ? { consolidation: true } : {}),
      }),
    120_000,
  );
}
