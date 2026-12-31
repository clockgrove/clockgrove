import {
  executeWorldCommand,
  LivePartition,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../packages/application/src/index.js";
import {
  FIXTURE_SCOPE,
  fixtureRequest,
} from "../packages/application/test/journal-request-fixture.js";
import type { WorldBehaviorPack } from "../packages/domain/src/index.js";
import { sha256Hex } from "../packages/kernel/src/index.js";
import { collectEntries } from "../packages/simulator/cli/manifest.js";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  seedGenesis,
} from "../packages/simulator/src/index.js";
import {
  buildWorldPack,
  decodeResource,
  validateWorldPack,
} from "../packages/world-pack-sdk/src/index.js";

// The worker of `pnpm run measure:step`: a place its owner keeps live, acted on through the
// application's own command path with a journal in memory. The runtime's clock stands still while a
// request computes, so a request does one thing and whoever sends it times it.

const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
let genesis: { document: LivePartition["document"]; behavior: WorldBehaviorPack };
let live: LivePartition;
let commands = 0;

/** Seeds the pack whose files, in base64, are `files`: its manifest and its resources by path. */
async function open(files: Record<string, string>) {
  const { "manifest.json": manifest, ...resources } = Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      Uint8Array.from(atob(text), (char) => char.charCodeAt(0)),
    ]),
  );
  const document = decodeResource(manifest!, "manifest.json");
  collectEntries(document, resources);
  const source = {
    manifest: document,
    resources,
    dependencyArtifacts: [],
  };
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source as never, packPorts);
  const validated = await validateWorldPack(source as never, packPorts);
  if (!built.ok || !validated.ok) throw new Error("the pack is refused");
  const { artifact } = built.value;
  const seeded = await seedGenesis({ artifact, source: built.value.source }, ports);
  if (!seeded.ok) throw new Error(seeded.error.path);
  const { state, schedules, randomState } = seeded.value.bundle;
  genesis = {
    document: { state, schedules, randomState } as never,
    behavior: behaviorPackOf(validated.value, artifact)!,
  };
  return { things: state.entities.length };
}

/** Runs one command on the live place and settles it, as the owner's journal does. */
async function step(type: string, payload: object) {
  const { behavior } = genesis;
  const { head } = live;
  const { tenantId, worldId, timelineId, partitionId, revision } = head;
  const { spaceId } = genesis.document.state.entities[0]!;
  const scope = { ...FIXTURE_SCOPE, tenantId, worldId, timelineId, partitionId, spaceId };
  commands += 1;
  const request = fixtureRequest(scope, `measured-${commands}`, []);
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      command: {
        ...request.command,
        schemaVersion: 1,
        type,
        payload,
        expected: { partitionRevision: revision },
      },
    } as never,
    {
      behavior: { behaviorFor: async () => behavior },
      journal: {
        executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
          append = run({
            document: live.document,
            live,
            schedules: [],
            coveredHeadSequence: 0n,
            revision,
            packContentHash: behavior.contentHash,
          });
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  live.settle(append.outcome === "committed");
  const { complete } = append.stableResult as { complete?: boolean };
  if (append.outcome !== "committed" || !complete)
    throw new Error(`${type}: ${JSON.stringify(append.stableResult)}`);
  return { events: append.events.length };
}

const advance = (ms: bigint) =>
  step("world.advance", {
    schemaVersion: 1,
    targetTime: live.head.simulationTime + ms,
    maxInputs: 1_024,
    maxEvents: 4_096,
  });

const operations: Record<string, () => Promise<object>> = {
  nothing: async () => ({}),
  start: async () => {
    live = new LivePartition(genesis.document);
    // The first step opens the world, and everyone's first choice is due in it.
    return advance(1n);
  },
  "act and minute": async () => {
    const rainIntensity = 100 + (commands % 100);
    const act = await step("world.weather.set", { schemaVersion: 2, rainIntensity });
    const minute = await advance(60_000n);
    return { events: act.events + minute.events };
  },
  night: () => advance(8n * 3_600_000n),
};

export default {
  async fetch(request: Request): Promise<Response> {
    const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
    try {
      const done = name === "open" ? open((await request.json()) as never) : operations[name]!();
      return Response.json(await done);
    } catch (error) {
      console.error(error);
      return new Response("the operation failed; the worker's log says why", { status: 500 });
    }
  },
};
