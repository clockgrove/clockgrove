// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 29
// test-claim: A chunk of a long advance sends each decision's captured input as what changed since
//   the last one, in statements of a bounded size, and every decision replays exactly from the record
import {
  continueWorldCommand,
  type DueWorkPorts,
  decodeCanonicalNode,
  encodeCanonicalNode,
  executeWorldCommand,
  retainedTraces,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import {
  type CapturedUtilityDecision,
  executeWorldKernel,
  replayUtilityCounterfactual,
} from "@clockgrove/kernel";
import {
  asWorldOwner,
  MAX_STATEMENT_BYTES,
  type PostgreSqlClient,
  PostgreSqlDueWorkReader,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
  readUtilityInput,
  withClientTransaction,
  writeWorldGraphInTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

/**
 * What writes a chunk: a lone command's journal, or the place's one journal, in a batch, running the
 * act alone, or standing aside for a lone command's journal.
 */
type Journal = "alone" | "place" | "place-alone" | "place-aside";

/** Wickerfold in this database, which `advance` lives a chunk on, towards two days on, at each call. */
async function wickerfold(fixture: DatabaseFixture, maxInputs: number) {
  await applyMigrations(fixture.tools, fixture.environment);
  const world = await testWorld("wickerfold");
  const provisioned = await provisionTestWorld(fixture, world, "principal-long");
  const { target, route } = provisioned.partition;
  const scope = { ...target, spaceId: route.spaceId };
  /** By chunk: what the kernel says each decision was scored on, and the bytes of each statement. */
  const captured: (readonly CapturedUtilityDecision[])[] = [];
  const statements: number[][] = [];
  const ownerGeneration = await withClient(fixture.environment, async (raw) => {
    const commands = new PostgreSqlCommandOwner(raw);
    const unowned = await commands.clockOwnerGeneration(scope);
    return commands.claimClockOwner(scope, "owner-long", unowned);
  });
  const through = BigInt(world.birth.state.simulationTime) + 172_800_000n;
  const command = advanceCommand(world, "long", through, null, { maxInputs, maxEvents: 4096 });
  const counted = (raw: PostgreSqlClient): PostgreSqlClient => ({
    query: (text, values = []) => {
      const texts = values.filter((value) => typeof value === "string");
      statements.at(-1)!.push(Buffer.byteLength(texts.join("")));
      return raw.query(text, values);
    },
  });
  const place = new PostgreSqlPlaceJournal(
    (work) => withClient(fixture.environment, (raw) => work(counted(raw))),
    { ownerGeneration },
  );
  const advance = (journal: Journal) =>
    withClient(fixture.environment, async (raw) => {
      let inputs: readonly CapturedUtilityDecision[] = [];
      const ports: DueWorkPorts = {
        journal:
          journal === "place"
            ? place
            : journal === "place-alone"
              ? place.forAct({ alone: true })
              : new PostgreSqlWorldCommandJournal(counted(raw)),
        behavior: provisioned.behavior,
        dueWork: new PostgreSqlDueWorkReader(raw),
        kernel: (input) => {
          const outcome = executeWorldKernel(input);
          if (outcome.ok) inputs = outcome.result.utilityInputs ?? [];
          return outcome;
        },
      };
      statements.push([]);
      const chunk = async () => {
        if (statements.length === 1)
          await executeWorldCommand(commandRequest(provisioned, command), ports);
        else await continueWorldCommand(provisioned.partition, ports);
      };
      await (journal === "place-aside" ? place.exclusive(chunk) : chunk());
      captured.push(inputs);
    });
  const key = { ...target, partitionId: route.partitionId };
  return { advance, captured, statements, provisioned, key };
}

/** Each chunk in the record: its captures, their bytes, how many are whole, and what it follows. */
async function recorded(fixture: DatabaseFixture) {
  const rows = await truthOf(fixture)(`SELECT json_agg(chunk ORDER BY n) FROM (
    SELECT CASE command_id WHEN 'long' THEN 0 ELSE split_part(command_id, ':', 4)::integer END AS n,
           command_id AS id, count(*) AS rows, sum(octet_length(document::text)) AS bytes,
           count(*) FILTER (WHERE prior_command_id IS NULL) AS whole,
           min(prior_command_id) FILTER (WHERE draft_index = 0) AS follows,
           bool_or(draft_index = 0 AND prior_command_id IS NULL) AS starts
      FROM clockgrove.decision_utility_inputs GROUP BY command_id) chunk`);
  return JSON.parse(rows) as {
    id: string;
    rows: number;
    bytes: number;
    whole: number;
    follows: string | null;
    starts: boolean;
  }[];
}

const wholeText = (input: unknown) => JSON.stringify(encodeCanonicalNode(input));

it("sends what changed since the last capture, and replays every decision from it", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { advance, captured, provisioned, key } = await wickerfold(fixture, 24);
    const journals = ["alone", "place", "place-alone", "place", "place-aside", "place"] as const;
    for (const journal of journals) await advance(journal);
    const chunks = await recorded(fixture);
    expect(chunks.map(({ rows }) => rows)).toEqual(journals.map(() => 24));
    // Only the first chunk starts with a whole capture: each other follows the chunk just before it.
    expect(chunks.map(({ follows }) => follows)).toEqual([
      null,
      ...chunks.slice(0, -1).map(({ id }) => id),
    ]);
    for (const [index, { bytes, whole }] of chunks.entries()) {
      // Written whole, the 24 decisions would be 24 captures.
      expect(whole).toBeLessThanOrEqual(1);
      expect(bytes).toBeLessThan(2 * Buffer.byteLength(wholeText(captured[index]![0])));
    }

    const truth = truthOf(fixture);
    // A row as they were recorded before: the whole capture, naming no other.
    const old = wholeText(captured[1]![7]);
    await truth(`INSERT INTO clockgrove.decision_utility_inputs
      (tenant_id,timeline_id,partition_id,command_id,draft_index,principal_id,authority_decision_id,document,input_hash)
      SELECT tenant_id,timeline_id,partition_id,command_id,1000,principal_id,authority_decision_id,
             '${old.replaceAll("'", "''")}',input_hash
        FROM clockgrove.decision_utility_inputs WHERE command_id='${chunks[1]!.id}' AND draft_index=7`);
    const traces: DecisionTrace[][] = [];
    for (const { id } of chunks) {
      const result = await truth(
        `SELECT result FROM clockgrove.command_receipts WHERE command_id='${id}'`,
      );
      const retained = retainedTraces(decodeOpaqueId(id, "CommandId"), JSON.parse(result));
      if (retained.status !== "available") throw new Error(`no traces for ${id}`);
      const drafts = decodeCanonicalNode(retained.drafts) as { decision: DecisionTrace }[];
      traces.push(drafts.map(({ decision }) => decision));
    }
    const { authorization } = provisioned;
    await withClient(fixture.environment, (client) =>
      withClientTransaction(client, { authorization }, () =>
        asWorldOwner(client, authorization, key, async () => {
          const read = (commandId: string, draftIndex: number) =>
            readUtilityInput(client, { ...key, commandId, draftIndex });
          expect(JSON.stringify(await read(chunks[1]!.id, 1000))).toBe(old);
          for (const [index, { id }] of chunks.entries())
            for (const [draftIndex, expected] of captured[index]!.entries()) {
              const node = await read(id, draftIndex);
              expect(JSON.stringify(node) === wholeText(expected)).toBe(true);
              const replayed = replayUtilityCounterfactual(
                decodeCanonicalNode(node) as CapturedUtilityDecision,
                traces[index]![draftIndex],
                [{ kind: "need", need: "hunger", value: 3500 }],
              );
              expect(replayed.status).toBe("compared");
            }
        }),
      ),
    );
  });
});

it.each<Journal>(["alone", "place"])(
  "sends 256 decisions in bounded statements, from a whole capture when the last is not here (%s)",
  async (journal) => {
    // The same world in two databases: what this process remembers of the first is not in the second.
    await withDisposableDatabase(async (fixture: DatabaseFixture) =>
      (await wickerfold(fixture, 1)).advance("alone"),
    );
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { advance, statements } = await wickerfold(fixture, 256);
      await advance(journal);
      expect(await recorded(fixture)).toMatchObject([{ rows: 256, starts: true }]);
      // The chunk is more than one statement may carry, and no statement carries more.
      const sent = statements.flat();
      expect(sent.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(MAX_STATEMENT_BYTES);
      expect(Math.max(...sent)).toBeLessThanOrEqual(MAX_STATEMENT_BYTES);
    });
  },
);

it.each<Journal>(["alone", "place"])(
  "reads every capture back when the last one ends a longer chain here than it did there (%s)",
  async (journal) => {
    await withDisposableDatabase(async (here: DatabaseFixture) => {
      await withDisposableDatabase(async (there: DatabaseFixture) => {
        const [one, other] = [await wickerfold(here, 100), await wickerfold(there, 100)];
        await other.advance("alone");
        await one.advance("alone");
        await one.advance("alone");
        // Not on what this process remembers of the other database, so its second chunk starts whole
        // and ends in the same capture as the first database's, a hundred differences sooner.
        await other.advance("alone");
        await one.advance(journal);
        expect((await recorded(there)).map(({ starts }) => starts)).toEqual([true, true]);
        expect((await recorded(here)).map(({ starts }) => starts)).toEqual([true, false, true]);
        const { authorization } = one.provisioned;
        const commandId = (await recorded(here))[2]!.id;
        await withClient(here.environment, (client) =>
          withClientTransaction(client, { authorization }, () =>
            asWorldOwner(client, authorization, one.key, async () => {
              for (const [draftIndex, expected] of one.captured[2]!.entries()) {
                const node = await readUtilityInput(client, { ...one.key, commandId, draftIndex });
                expect(JSON.stringify(node) === wholeText(expected)).toBe(true);
              }
            }),
          ),
        );
      });
    });
  },
);

it("writes a graph longer than one statement may carry in bounded statements", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { provisioned, key } = await wickerfold(fixture, 1);
    const { authorization } = provisioned;
    const eventId = await truthOf(fixture)("SELECT min(event_id) FROM clockgrove.events");
    const nodes = Array.from({ length: 2000 }, (_, index) => ({
      nodeId: `${index}-${"é".repeat(300)}`,
      kind: "object" as const,
      eventId,
    }));
    const sent: number[] = [];
    const written = await withClient(fixture.environment, (raw) => {
      const client: PostgreSqlClient = {
        query: (text, values = []) => {
          sent.push(
            Buffer.byteLength(values.filter((value) => typeof value === "string").join("")),
          );
          return raw.query(text, values);
        },
      };
      return withClientTransaction(client, { authorization }, () =>
        writeWorldGraphInTransaction(client, key, { nodes, ops: [] }, authorization),
      );
    });
    expect(written).toBe(nodes.length);
    expect(sent.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(MAX_STATEMENT_BYTES);
    expect(Math.max(...sent)).toBeLessThanOrEqual(MAX_STATEMENT_BYTES);
  });
});
