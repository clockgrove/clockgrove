// test-tier: 0
// test-seconds: 15
// test-claim: Media image failure or timeout gates both bindings, stops the uploader and lets a fresh deploy reuse a completed push.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  boundedDeploymentPhase,
  mediaImagePhase,
  prepareMediaContainers,
  publishWorker,
  tofuLimits,
} from "../../scripts/ci/deploy.mjs";

// Real phase, context and process supervisor. Local CLI stand-ins replace the registry and Docker.
it("stops a slow upload, retries a failed upload and publishes only a registry image", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "media-phase-"));
  try {
    const log = path.join(root, "calls");
    const wrangler = path.join(root, "wrangler");
    await writeFile(
      wrangler,
      `#!/bin/sh
set -eu
case "$*" in
  "containers images list --json") echo list >> "$LOG"; cat "$CATALOG";;
  "containers registries credentials --push --pull --json") echo "$CREDENTIAL";;
  deploy*) echo deploy >> "$LOG";;
  *) exit 9;;
esac
`,
      { mode: 0o755 },
    );
    await writeFile(
      path.join(root, "docker"),
      `#!/bin/sh
set -eu
test "$1" = --config
shift 2
echo "$1" >> "$LOG"
case "$1" in
  build)
    test "$2" = --platform=linux/amd64
    test "$3" = --provenance=false
    test "$4" = --load
    test "$5" = -t
    test -x "$7/runtime/clockgrove-media"
    test "$MODE" != broken;;
  login) test "$(cat)" = "$MODE";;
  push)
    if test "$MODE" = slow; then
      trap '' INT
      sleep 120 &
      echo $! > "$LOG.pid"
      wait
    fi
    test "$MODE" != failed
    printf '[{"name":"cave--live-media","tags":["%s"]}]' "$(echo "$2" | cut -d: -f2)" > "$CATALOG"
    echo "$2" > "$LOG.image";;
  *) exit 9;;
esac
`,
      { mode: 0o755 },
    );
    const catalog = path.join(root, "catalog");
    await writeFile(catalog, "[]");
    const calls = async () => (await readFile(log, "utf8")).trim().split("\n");
    const result = { phases: [] };
    const deploy = async (mode) => {
      const cwd = await mkdtemp(path.join(root, "deploy-"));
      const worker = {
        name: "cave--live",
        account_id: "account",
        migrations: [],
        durable_objects: { bindings: [] },
      };
      const phase = (name, bin, args) =>
        boundedDeploymentPhase(
          result,
          {},
          name,
          bin,
          args,
          0,
          {
            cwd,
            env: {
              PATH: root + ":" + process.env.PATH,
              LOG: log,
              CATALOG: catalog,
              MODE: mode,
              CREDENTIAL: JSON.stringify({ username: "user", password: mode }),
              CLOUDFLARE_ACCOUNT_ID: "account",
            },
          },
          mode === "slow" ? { ...tofuLimits, budgetSeconds: 7, floorSeconds: 1 } : tofuLimits,
        );
      await prepareMediaContainers(
        phase,
        worker,
        { container: { class_name: "MediaFactoryDO" } },
        { container: { class_name: "MediaCheckDO" } },
        wrangler,
      );
      const file = path.join(cwd, "worker.json");
      await writeFile(file, JSON.stringify(worker));
      await publishWorker(phase, wrangler, file, {});
      return worker.containers;
    };
    await expect(deploy("broken")).rejects.toThrow(mediaImagePhase + " failed");
    await expect(deploy("slow")).rejects.toThrow(
      mediaImagePhase + " stopped: no result within 6 s",
    );
    expect(result.phases.at(-1)).toMatchObject({
      command: [mediaImagePhase],
      status: "unknown",
      reason: "timeout",
    });
    const pid = (await readFile(log + ".pid", "utf8")).trim();
    const state = await readFile("/proc/" + pid + "/stat", "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (state) expect(state.split(" ")[2]).toBe("Z");
    await expect(deploy("failed")).rejects.toThrow(mediaImagePhase + " failed");
    const build = ["list", "build"];
    const upload = ["list", "build", "login", "push"];
    expect(await calls()).toEqual([...build, ...upload, ...upload]);
    const containers = await deploy("retry");
    const image = (await readFile(log + ".image", "utf8")).trim();
    expect(image).toMatch(/^registry\.cloudflare\.com\/account\/cave--live-media:[a-f0-9]{64}$/u);
    expect(containers.map((c) => c.image)).toEqual([image, image]);
    for (const c of containers) expect(c).not.toHaveProperty("image_build_context");
    await writeFile(path.join(root, "unrelated"), "another commit");
    expect(await deploy("unchanged")).toEqual(containers);
    expect(await calls()).toEqual([
      ...build,
      ...upload,
      ...upload,
      ...upload,
      "deploy",
      "list",
      "deploy",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
