// Synthetic reports exist only inside temporary directories owned by verifier regression tests.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  coveragePlan,
  graphCommand,
  inventoryCommand,
  journalChecks,
  laneCommand,
  lanes,
  parents,
  portableTasks,
} from "../../../scripts/ci/distributed-long-run-plan.mjs";
import {
  hashesAt,
  laneFiles,
  summary,
  verifyLane,
} from "../../../scripts/ci/distributed-long-run-proof.mjs";
import { digest } from "../../../scripts/ci/evidence.mjs";

const json = (dir, name, obj) => writeFile(path.join(dir, name), JSON.stringify(obj));
export async function distributedFixture(directory, candidate, execution, source) {
  const plan = await coveragePlan(source);
  const kickoff = Date.now() - 10000;
  const startedAt = new Date(kickoff).toISOString();
  const tested = [];
  for (const id of lanes) {
    const dir = path.join(directory, "lanes", id);
    await mkdir(dir, { recursive: true });
    const output = `/tmp/example-qualification/${id}`;
    const lane = {
      kind: "clockgrove.distributed-long-run-lane",
      version: 1,
      id,
      output,
      candidate,
      execution,
      runner: {
        name: "example",
        job: "long-run",
        environment: "github-hosted",
        bootDigest: digest(id),
      },
      startedAt,
    };
    let tick = kickoff;
    const receipt = async (name, command, log) => {
      const begin = tick + 100,
        end = tick + 200;
      await writeFile(path.join(dir, `${name}.log`), log);
      await json(dir, `${name}.result.json`, {
        ...candidate,
        command,
        status: "passed",
        exitCode: 0,
        signal: null,
        errorCode: null,
        startedAt: new Date(begin).toISOString(),
        completedAt: new Date(end).toISOString(),
        outputDigest: digest(log),
      });
      tick = end;
      return { startTime: begin, endTime: end, exitCode: 0 };
    };
    if (id === "portable") {
      await receipt("inventory", inventoryCommand(output), "collected");
      await json(
        dir,
        "registrations.json",
        Object.values(parents)
          .flat()
          .map(([file, name]) => ({ file, name })),
      );
      await receipt(
        "graph",
        graphCommand,
        JSON.stringify({
          tasks: [...portableTasks, "@clockgrove/runtime#test:long-run"].map((taskId) => ({
            taskId,
            command: "example",
          })),
        }),
      );
      const time = await receipt("command", laneCommand(id, output), "portable");
      await json(dir, "turbo.json", {
        execution: { ...time, failed: 0, cached: 0 },
        tasks: portableTasks.map((taskId) => ({
          taskId,
          command: "example",
          cache: { status: "MISS" },
          execution: time,
        })),
      });
    } else {
      const sample = "a".repeat(64);
      const spec = plan[id];
      const log = [
        ...Object.entries(spec.native).map(
          ([key, hash]) =>
            `native-owner ${key}: match actual ${hash ?? sample} expected ${hash ?? sample} (1 commands, 0 continuation chunks, 0 retries, 0 restarts, 1 ms)`,
        ),
        ...spec.autonomous.map(
          (key) =>
            `autonomous parity ${key} actual ${sample} expected ${sample} semantic ${sample} reference ${sample} revision 1 journal 1 continuation none`,
        ),
        ...spec.governed.map((pair) => {
          const [label, key] = pair.split(" ");
          return `native-owner ${label} parity ${key}: match`;
        }),
      ].join("\n");
      const { startTime } = await receipt("command", laneCommand(id, output), log);
      await json(dir, "parents.json", {
        success: true,
        numFailedTests: 0,
        numFailedTestSuites: 0,
        startTime,
        testResults: parents[id].map(([name, title]) => ({
          name,
          assertionResults: [{ title, status: "passed" }],
        })),
      });
      if (id === "journal") {
        await mkdir(path.join(dir, "wave2"));
        const runs = Object.entries(spec.journal).map(([key, hash]) => {
          const [set, location, run] = key.split(":");
          const split = location.lastIndexOf("/");
          return {
            set,
            pack: location.slice(0, split),
            scenario: location.slice(split + 1),
            run,
            passed: true,
            finalStateHash: hash ?? sample,
            reference: set === "scenarios" ? "golden" : "pure",
            kernelCalls: 1,
            kernelMs: 1,
            events: 1,
            snapshots: 1,
            suffixEvents: 1,
            journalMs: 1,
            journalLatencyMs: { p50: 1, p95: 1 },
            replay: { events: 1, ms: 1 },
            checks: journalChecks.map((id) => ({ id, passed: true })),
          };
        });
        await json(dir, "wave2/journal-long-runs.json", {
          kind: "clockgrove.wave2-journal-long-runs",
          version: 1,
          candidate,
          runs,
        });
      }
    }
    lane.artifacts = await hashesAt(dir, laneFiles(id));
    await json(dir, "lane.json", lane);
    tested.push(await verifyLane({ dir, id, candidate, execution, startedAt, plan }));
  }
  const result = summary(candidate, execution, startedAt, tested);
  await json(directory, "distributed-long-run.json", result);
  await writeFile(
    path.join(directory, "journal-long-runs.json"),
    await readFile(path.join(directory, "lanes/journal/wave2/journal-long-runs.json")),
  );
  return result;
}
