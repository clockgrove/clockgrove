import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { calibrate } from "../../../../packages/testkit/src/host-calibration.mjs";
import { validateNativeSoakHorizon } from "../../../../packages/testkit/src/soak/native.mjs";
import { nativeQualificationContext } from "./native-qualification-context.ts";

const [directory, horizon, route, calibration] = process.argv.slice(2);
const routes = ["off", "scripted"];
const isChild = process.send && routes.includes(route) && process.argv.length === 6;
if (!directory || (!isChild && process.argv.length !== 4))
  throw new Error("Usage: native-soak-cli.mjs <output-directory> <horizon-days:1..365>");
const horizonDays = validateNativeSoakHorizon(Number(horizon));

if (isChild) {
  assert.ok(Number.isSafeInteger(Number(calibration)) && Number(calibration) > 0);
  await nativeQualificationContext.run(
    { file: "apps/runtime/test/world-owner/native-soak-cli.mjs", run: "native fixture soak" },
    async () => {
      const { runNativeSoakRoute } = await import("./native-soak.ts");
      await runNativeSoakRoute(
        resolve(directory),
        horizonDays,
        route,
        Number(calibration),
        promisify(process.send.bind(process)),
      );
    },
  );
} else {
  const calibrationMs = calibrate();
  const entries = new Map();
  // Keep both independent native hosts in native-year's process group for deadline cleanup.
  const results = await Promise.allSettled(
    routes.map(async (name) => {
      const child = fork(import.meta.filename, [directory, horizon, name, String(calibrationMs)]);
      child.once("message", (entry) => entries.set(name, entry));
      const [code, signal] = await once(child, "close");
      assert.equal(code, 0, `Native ${name} route exited with ${signal ?? code}`);
      assert.equal(entries.get(name)?.route, name, "Missing native route evidence");
    }),
  );
  const failure = results.find((result) => result.status === "rejected");
  const manifest = {
    kind: "clockgrove.native-year-qualification",
    horizonDays,
    status: failure ? "failed" : "passed",
    routes: routes.filter((name) => entries.has(name)).map((name) => entries.get(name)),
  };
  await writeFile(resolve(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  if (failure) throw failure.reason;
}
