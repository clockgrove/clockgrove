import { writeSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { expect, it, vi } from "vitest";
import { KeptLooks, type LookedPack } from "../apps/runtime/src/kept-looks.js";
import { PostgreSqlCommandOwner } from "../apps/runtime/src/world-commands.js";
import { grownWorld, replaceStoredState, settleLamp } from "../apps/runtime/test/stored-state.js";
import { testPlayerCaller } from "../apps/runtime/test/trusted-context.js";
import { visitorFixture } from "../apps/runtime/test/visitor-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  withClient,
} from "../apps/runtime/test/world-fixture.js";
import {
  executeWorldCommand,
  LivePartition,
  WorldTimeWorkPendingError,
} from "../packages/application/src/index.js";
import { constructTrustedExecutionContext } from "../packages/contracts/src/trusted.js";
import type { WorldEntity } from "../packages/domain/src/index.js";
import {
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
} from "../packages/persistence/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "./database/lib.mjs";

// `pnpm run measure:act` (issue 1964): how long one act, or one look, takes, by the size of the world
// and by where its things are, through the place owner's own journal on PostgreSQL. It asserts that each act
// commits and prints times; it holds no act to a time.

const SIZES = [128, 1_280, 12_800, 50_000] as const;
/** Each act kind's timed runs at one size: at most this many, or as many as fit in the time. */
const RUNS = 15;
const RUNS_MS = 1_200;
const FEWEST_RUNS = 5;

/** Milliseconds spent in the kernel, by whether the call is the look for due work, and in PostgreSQL. */
const spent = { due: 0, kernel: 0, postgres: 0 };
type Spent = Record<keyof typeof spent, number>;

/** The one ceiling on things, lifted for this file: the owner refuses to open a larger world. */
vi.mock(import("../packages/domain/src/index.js"), async (original) => ({
  ...(await original()),
  WORLD_MAX_THINGS: 50_000 as never,
}));
/** The kernel, timed. The application compares it by identity, so it still runs on the live world. */
vi.mock(import("../packages/kernel/src/index.js"), async (original) => {
  const kernel = await original();
  const timed: typeof kernel.executeWorldKernel = (input, options) => {
    const begun = performance.now();
    try {
      return kernel.executeWorldKernel(input, options);
    } finally {
      spent[isLookForDueWork(input) ? "due" : "kernel"] += performance.now() - begun;
    }
  };
  return { ...kernel, executeWorldKernel: timed };
});

function isLookForDueWork({ input }: { readonly input: unknown }): boolean {
  const { command } = input as {
    readonly command?: { readonly type: string; readonly payload: { readonly lazy?: boolean } };
  };
  return command?.type === "world.advance" && command.payload.lazy === true;
}

const timedClient = (client: PostgreSqlClient): PostgreSqlClient => ({
  async query(text, values) {
    const begun = performance.now();
    try {
      return await client.query(text, values);
    } finally {
      spent.postgres += performance.now() - begun;
    }
  },
});

/** The space the acts happen in, whose frame has its name, and the things they move there. */
const HERE = "beacon.gallery";
const MOVED = ["beacon.chair", "beacon.axe-01"];
/** Where the things the acts leave alone are: in the other spaces, or all beside the moved ones. */
const LAYOUTS = {
  "other places": ["beacon.hall", "beacon.store", "beacon.tower"],
  "the same place": [HERE],
} as const;
type Layout = keyof typeof LAYOUTS;

function laidOut(entities: readonly WorldEntity[], layout: Layout): readonly WorldEntity[] {
  const spaces = LAYOUTS[layout];
  let index = 0;
  return entities.map((entity) => {
    if (MOVED.includes(entity.objectId))
      return {
        ...entity,
        spaceId: HERE,
        pose: { ...entity.pose, frameId: HERE, coordinates: [300n, 100n] },
      } as unknown as WorldEntity;
    if (!entity.objectId.startsWith("far.")) return entity;
    const spaceId = spaces[index % spaces.length]!;
    // A grid over the space's floor, which is 2,000 by 1,000 in each of them.
    const coordinates = [BigInt((index * 7) % 2_000), BigInt(Math.floor(index / 285) * 5)];
    index += 1;
    const frameId = spaceId === "beacon.hall" ? "frame-hall" : spaceId;
    // A copy of the lamp, without the shelter the lamp gives.
    const { shelter: _shelter, ...thing } = entity;
    return {
      ...thing,
      spaceId,
      pose: { ...entity.pose, frameId, coordinates },
    } as unknown as WorldEntity;
  });
}

interface Timing extends Spent {
  readonly total: number;
  /** Things and records read to put the whole state together. */
  readonly whole: number;
}

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** One world on a database of its own, whose owner acts once `turn` has come. */
async function withWorld(
  size: number,
  layout: Layout,
  turn: () => Promise<unknown>,
  use: (time: (kind: Kind, runs: number) => Promise<Timing[]>) => Promise<void>,
): Promise<void> {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const visitors = await visitorFixture(fixture);
    const { provisioned, route, sql, submit } = visitors;
    const { state, stored } = grownWorld(provisioned.world, size, (entities) =>
      laidOut(entities, layout),
    );
    // The pack describes every thing, as an ordinary one does: the visitors' policy grows with the world.
    const described = <P extends typeof visitors.policy>(policy: P): P => ({
      ...policy,
      entities: [
        ...policy.entities,
        ...state.entities.flatMap(({ objectId }) =>
          objectId.startsWith("far.")
            ? [{ id: objectId, name: "Lamp", description: "One lamp among many." }]
            : [],
        ),
      ],
    });
    visitors.visitors.policy = described(visitors.policy);
    await sql(
      `SET session_replication_role = replica; ${replaceStoredState(route.partitionId, stored)}`,
    );
    await sql("VACUUM ANALYZE clockgrove.partition_state_rows");
    await turn();
    await withClient(fixture.environment, async (client) => {
      const journal = new PostgreSqlPlaceJournal(timedClient(client), { ownerGeneration: 0n });
      const begun = vi.spyOn(LivePartition.prototype, "begin");
      const live = () => begun.mock.contexts.at(-1) as LivePartition;
      const owner = new PostgreSqlCommandOwner(timedClient(client));
      const looks = new KeptLooks(() => journal);
      // A look reads the installed pack from PostgreSQL, once; it too describes every thing.
      const read = looks.pack.bind(looks);
      let grown: LookedPack | undefined;
      vi.spyOn(looks, "pack").mockImplementation(async (...asked) => {
        const pack = await read(...asked);
        const { installed } = pack;
        grown ??= { ...pack, installed: { ...installed, policy: described(installed.policy) } };
        return grown;
      });
      const { tenantId, worldId, timelineId } = visitors.target;
      const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      const visitor = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...visitors.identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: visitors.authorization.privacyCeiling,
        correlationId: "look",
        requestId: "look",
        codeVersion: "measured",
        protocolVersion: 1,
      });
      let acts = 0;
      const act = async (kind: Kind) => {
        acts += 1;
        const id = `measured-${acts}`;
        const odd = acts % 2 === 1;
        if (kind === VISITOR) {
          held = !held;
          const action = { kind: held ? "pickup" : "drop", objectId: "beacon.axe-01" };
          return submit(id, action, live().head.revision, undefined, undefined, undefined, journal);
        }
        const { revision } = live().head;
        const pose = { frameId: HERE, frameVersion: 1, coordinates: [odd ? "305" : "310", "100"] };
        const settle = {
          ...settleLamp(provisioned.world, "reader", id, "0", revision),
          payload: { schemaVersion: 1, objectId: "beacon.chair", pose },
        };
        const command =
          kind === "the weather is set"
            ? {
                ...settle,
                type: "world.weather.set",
                payload: { schemaVersion: 2, rainIntensity: odd ? 1_000 : 2_000 },
              }
            : settle;
        const later = kind === "a chair is moved, clock running";
        return executeWorldCommand(
          {
            ...commandRequest(provisioned, command),
            ...(later && { runAt: live().head.simulationTime + 1n }),
          },
          { journal, behavior: provisioned.behavior },
        );
      };
      let held = false;
      // The visitor arrives in the hall and goes north to the gallery.
      for (const [id, exit] of [["measured-join"], ["measured-north", "north"]] as const)
        await submit(id, exit, null, undefined, undefined, undefined, journal);
      /** Runs what is due by the next act's time, untimed. */
      const catchUp = async () => {
        const { simulationTime, revision } = live().head;
        acts += 1;
        const due = advanceCommand(provisioned.world, `due-${acts}`, simulationTime + 1n, revision);
        const settled = await executeWorldCommand(commandRequest(provisioned, due), {
          journal,
          behavior: provisioned.behavior,
        });
        expect(settled.value).toMatchObject({ status: "committed" });
      };
      const timeOne = async (kind: Kind): Promise<Timing> => {
        // A visitor acts, or looks, on a world the act before it changed, as in a place in play.
        if (kind === VISITOR || kind === LOOK) await act("a chair is moved");
        const whole = live().steps()!.materialized;
        Object.assign(spent, { due: 0, kernel: 0, postgres: 0 });
        const from = performance.now();
        if (kind === LOOK) {
          const look = await owner.look(scope, visitor, looks);
          const total = performance.now() - from;
          expect(look).toMatchObject({ ok: true, spaceId: HERE });
          return { ...spent, total, whole: live().steps()!.materialized - whole };
        }
        const result = await act(kind).catch((error: unknown) => {
          if (error instanceof WorldTimeWorkPendingError) return undefined;
          throw error;
        });
        const total = performance.now() - from;
        // An act that finds work due waits for it, so it is not the act to time.
        if (result === undefined) {
          await catchUp();
          return timeOne(kind);
        }
        expect({ kind, ...result.value }).toEqual({ ...result.value, kind, status: "committed" });
        return { ...spent, total, whole: live().steps()!.materialized - whole };
      };
      await use(async (kind, runs) => {
        // The first act of a kind also pays for what the one before it left to read.
        await timeOne(kind);
        const timings: Timing[] = [];
        const from = performance.now();
        while (
          timings.length < runs &&
          (timings.length < FEWEST_RUNS || performance.now() - from < RUNS_MS)
        )
          timings.push(await timeOne(kind));
        return timings;
      });
    });
  });
}

const VISITOR = "a visitor picks up or drops the axe";
const LOOK = "a visitor looks";
const KINDS = [
  "a chair is moved",
  "a chair is moved, clock running",
  VISITOR,
  LOOK,
  "the weather is set",
] as const;
type Kind = (typeof KINDS)[number];

it("times one act at each size, with the other things elsewhere and beside it", async () => {
  const print = (line: string) => writeSync(1, `${line}\n`);
  const cells: string[] = [];
  // The worlds are made side by side and timed one at a time, when all of them are ready.
  const worlds = (Object.keys(LAYOUTS) as Layout[]).flatMap((layout) =>
    SIZES.map((size) => ({ layout, size, ready: Promise.withResolvers<void>() })),
  );
  let turn: Promise<unknown> = Promise.all(worlds.map(({ ready }) => ready.promise));
  await Promise.all(
    worlds.map(async ({ layout, size, ready }, index) => {
      const mine = turn;
      const done = Promise.withResolvers<void>();
      turn = done.promise;
      try {
        const myTurn = () => {
          ready.resolve();
          return mine;
        };
        await withWorld(size, layout, myTurn, async (time) => {
          // The first world also warms the compiler, untimed.
          if (index === 0) for (const kind of KINDS) await time(kind, 60);
          for (const kind of KINDS) {
            const timings = await time(kind, RUNS);
            const of = (pick: (timing: Timing) => number) => median(timings.map(pick));
            const ms = (pick: (timing: Timing) => number) => of(pick).toFixed(1);
            cells.push(
              `| ${kind} | ${layout} | ${size.toLocaleString("en")} | ${ms((t) => t.total)} | ${ms((t) => t.due)} | ${ms((t) => t.kernel)} | ${ms((t) => t.postgres)} | ${ms((t) => t.total - t.due - t.kernel - t.postgres)} | ${of((t) => t.whole).toLocaleString("en")} | ${timings.length} |`,
            );
          }
        });
      } finally {
        ready.resolve();
        done.resolve();
      }
    }),
  );
  print(`\nMedian milliseconds on ${cpus()[0]?.model} (${availableParallelism()} threads), Node ${process.version}, PostgreSQL on the same machine.
"Look" is the trial advance that looks for due work; "whole" counts the things and records read to put the whole state together.\n
| Act | Other things are in | Things | Total | Look | Kernel | PostgreSQL | Rest | Whole | Runs |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const kind of KINDS)
    for (const cell of cells) if (cell.startsWith(`| ${kind} |`)) print(cell);
});
