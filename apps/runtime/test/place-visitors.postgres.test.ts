// test-tier: 0
// test-seconds: 20
// test-claim: Visitor acts among standing sounds, and acts whose actors learned something, step on a place's memory and batch with the answers and rows today's journal writes, and a revoked visitor or a new belief refuses the batch that relied on it
import {
  executeWorldCommand,
  type JournalExecuteResult,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { recordCommittedPerceptions } from "../src/perceptions.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

// Issue 1968, part 6. The expected side is today's per-command journal on its own database.

type Visitors = Awaited<ReturnType<typeof visitorFixture>>;
type Visitor = Visitors["identity"];

const RECEIPT_COLUMNS = "'created_at','committed_at','recorded_at','trace_id'";
/** Every row the acts wrote, private evidence and decision reads included, without wall times. */
const written = (sql: (query: string) => Promise<string>) =>
  sql(`SELECT jsonb_build_object(
    'receipts', (SELECT jsonb_agg(jsonb_set(to_jsonb(r) - ARRAY[${RECEIPT_COLUMNS}], '{result,events}',
        coalesce((SELECT jsonb_agg(e - 'recordedAt') FROM jsonb_array_elements(r.result->'events') e), '[]'))
      ORDER BY command_id) FROM clockgrove.command_receipts r),
    'decisions', (SELECT jsonb_agg(to_jsonb(d) - ARRAY[${RECEIPT_COLUMNS},'decided_at'] ORDER BY command_id)
      FROM clockgrove.authority_decisions d),
    'events', (SELECT jsonb_agg(to_jsonb(e) - ARRAY['recorded_at','event_bytes','transaction_id','journal_position','trace_id']
      ORDER BY partition_id, partition_sequence, event_id) FROM clockgrove.events e),
    'reads', (SELECT jsonb_agg(to_jsonb(c) - ARRAY['recorded_at','created_at'] ORDER BY command_id, draft_index)
      FROM clockgrove.decision_cognition_reads c),
    'schedules', (SELECT jsonb_agg(to_jsonb(s) - ARRAY['created_at','updated_at'] ORDER BY schedule_id)
      FROM clockgrove.partition_schedules s),
    'state', (SELECT jsonb_agg(jsonb_build_array(state_hash, document_hash, covered_head_sequence, clock_policy))
      FROM clockgrove.partition_states))::text`);

const untimed = (value: unknown) =>
  JSON.stringify(value, (key, item: unknown) =>
    key === "recordedAt" ? undefined : typeof item === "bigint" ? `${item}n` : item,
  );

async function addVisitor({ sql, target }: Visitors, name: string): Promise<Visitor> {
  await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${name}');
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT tenant_id,world_id,timeline_id,space_id,'${name}','${name}-member','${name}-persona',roles,grants,privacy_ceiling,now()
      FROM clockgrove.world_memberships WHERE principal_id='reader'`);
  return {
    principalId: decodeOpaqueId(name, "PrincipalId"),
    worldMembershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
    personaId: decodeOpaqueId(`${name}-persona`, "WorldPersonaId"),
  };
}

const revoke = (name: string) =>
  `UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='${name}'`;

/** A client that notes every statement, to count loads and batches. */
function recording(client: PostgreSqlClient) {
  const statements: string[] = [];
  const count = (part: string) => statements.filter((text) => text.includes(part)).length;
  return {
    loads: () => count("AS aggregate"),
    lone: () => count("clockgrove.begin_command("),
    client: {
      query: (text: string, values?: readonly unknown[]) => {
        statements.push(text);
        return client.query(text, values);
      },
    } satisfies PostgreSqlClient,
  };
}

/** Joins, moves, takes, gifts, words, lights and refusals by two visitors in a dark place that hums,
 * and a character who boxes the light. `at` marks an act that names the revision it expects. */
function visit(alice: Visitor) {
  const to = { kind: "persona", personaId: alice.personaId };
  const sense = (kind: string, target?: string) => ({
    action: { kind, ...(target && { target }) },
  });
  const boxes = { objectId: "beacon.hammer", containerId: "beacon.chest" };
  return [
    { key: "join" },
    { key: "alice-join", by: alice },
    { key: "lost", input: "north" },
    { key: "unheard", input: { kind: "pickup", objectId: "Axe" }, at: true },
    { key: "hear", type: "visitor.sense", input: sense("listen") },
    { key: "light", type: "visitor.sense", input: sense("light", "beacon.hammer") },
    {
      key: "alice-lights",
      by: alice,
      type: "visitor.sense",
      input: sense("light", "beacon.hammer"),
    },
    { key: "take", input: { kind: "pickup", objectId: "visitor-object-9" }, at: true },
    { key: "whisper", type: "visitor.whisper", input: { text: "Here", recipient: to } },
    { key: "give", input: { kind: "give", objectId: "visitor-object-9", recipient: to }, at: true },
    {
      key: "give-again",
      input: { kind: "give", objectId: "visitor-object-9", recipient: to },
      at: true,
    },
    { key: "say", by: alice, type: "visitor.say", input: { text: "Thank you" } },
    { key: "up", by: alice, input: "north", at: true },
    { key: "far", type: "visitor.whisper", input: { text: "Gone?", recipient: to } },
    { key: "snuff", type: "visitor.sense", input: sense("extinguish", "beacon.hammer") },
    { key: "relight", type: "visitor.sense", input: sense("light", "beacon.hammer") },
    { key: "box", type: "containment.put", input: boxes, at: true, character: true },
  ] as const satisfies readonly Step[];
}
interface Step {
  readonly key: string;
  readonly input?: string | object;
  readonly type?: string;
  readonly by?: Visitor;
  readonly at?: true;
  readonly character?: true;
}

it("batches visitor acts and what they sense, with the rows today's journal writes, and reads a revoked listener again", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await withDisposableDatabase(async (expectedFixture: DatabaseFixture) => {
      const [place, today] = [
        await visitorFixture(fixture, "dark"),
        await visitorFixture(expectedFixture, "dark"),
      ];
      const people = [place, today];
      let alice!: Visitor;
      for (const world of people) {
        alice = await addVisitor(world, "alice");
        // Someone who visited and was sent away hears nothing.
        await world.submit("gone-join", undefined, null, await addVisitor(world, "gone"));
        await world.sql(revoke("gone"));
      }
      const run = (
        world: Visitors,
        step: Step,
        revision: bigint | null,
        journal?: Parameters<Visitors["submit"]>[6],
      ) =>
        world.submit(
          step.key,
          step.input,
          revision,
          step.character
            ? { ...world.identity, personaId: decodeOpaqueId("beacon.master", "WorldPersonaId") }
            : (step.by ?? world.identity),
          step.type,
          undefined,
          journal,
        );
      const steps = visit(alice);
      const lone: WorldCommandResult[] = [];
      const revisions: (bigint | null)[] = [];
      for (const step of steps) {
        const revision =
          "at" in step
            ? BigInt(await today.sql("SELECT revision FROM clockgrove.partition_states"))
            : null;
        revisions.push(revision);
        lone.push(await run(today, step, revision));
      }
      await withClient(fixture.environment, async (raw) => {
        const sent = recording(raw);
        const gate = Promise.withResolvers<void>();
        let held: Promise<void> | undefined = gate.promise;
        const journal = new PostgreSqlPlaceJournal((work) => work(sent.client), {
          ownerGeneration: 0n,
          testHooks: {
            beforeWrite: async () => {
              const first = held;
              held = undefined;
              await first;
            },
          },
        });
        // Each act arrives once the one before it is in the memory, the first write held open.
        const answers: Promise<WorldCommandResult>[] = [];
        for (const [index, step] of steps.entries()) {
          const stepped = Promise.withResolvers<void>();
          const answer = run(
            place,
            step,
            revisions[index]!,
            journal.forAct({ stepped: () => stepped.resolve() }),
          );
          answers.push(answer);
          await Promise.race([stepped.promise, answer]);
        }
        gate.resolve();
        const settled = await Promise.all(answers);
        expect(journal.batches).toEqual([1, steps.length - 1]);
        expect([sent.loads(), sent.lone()]).toEqual([1, 0]);
        expect(untimed(settled)).toBe(untimed(lone));
        const refused = settled.flatMap((answer, index) =>
          answer.outcome === "rejected" ? [steps[index]!.key] : [],
        );
        expect(refused).toEqual(["lost", "unheard", "give-again", "far"]);
        // The hum stopped and came back for both visitors, and for nobody sent away.
        const hearers = (world: Visitors, command: string) =>
          world.sql(`SELECT string_agg(DISTINCT payload->>'principalId', ',' ORDER BY payload->>'principalId')
            FROM clockgrove.events WHERE event_type='visitor.hearing' AND command_id='${command}'`);
        expect(await hearers(place, "light")).toBe("alice,reader");
        expect(JSON.parse(await written(place.sql))).toEqual(JSON.parse(await written(today.sql)));

        // Alice is sent away beside the place: the batch that counted on her hearing is refused, and
        // the act is stepped again on what is true now.
        await place.sql(revoke("alice"));
        const last = {
          key: "unbox",
          type: "containment.remove",
          at: true,
          character: true,
        } as const;
        const unbox = {
          ...last,
          input: { objectId: "beacon.hammer", containerId: "beacon.chest" },
        };
        const revision = BigInt(
          await place.sql("SELECT revision FROM clockgrove.partition_states"),
        );
        expect((await run(place, unbox, revision, journal)).outcome).not.toBe("rejected");
        expect(await hearers(place, "unbox")).toBe("reader");
        expect([sent.loads(), sent.lone()]).toEqual([2, 0]);
        // A visitor sent away gets the refusal a lone command gives, and nothing is written.
        await expect(run(place, { key: "alice-back", by: alice }, null, journal)).rejects.toThrow(
          "You do not have permission to visit this world.",
        );
        expect(
          await place.sql(
            "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='alice-back'",
          ),
        ).toBe("0");
      });
    });
  });
});

it("steps acts whose actors learned something on the memory, and reads it again when it changes", async () => {
  const world = await testWorld("fixture/reference");
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await withDisposableDatabase(async (expectedFixture: DatabaseFixture) => {
      const sides = [];
      for (const database of [fixture, expectedFixture]) {
        await applyMigrations(database.tools, database.environment);
        sides.push(await provisionTestWorld(database, world, "principal-place"));
      }
      const [provisioned, expected] = sides as [(typeof sides)[0], (typeof sides)[0]];
      const start = BigInt(world.birth.state.simulationTime);
      const HOUR = 3_600_000n;
      await withClient(fixture.environment, (raw) =>
        withClient(expectedFixture.environment, async (other) => {
          const sent = recording(raw);
          // What each commit perceived, as the owner's notifier is told it.
          const committed: JournalExecuteResult[] = [];
          const notifier = {
            notify: async (result: JournalExecuteResult) => {
              committed.push(result);
            },
          };
          const journal = new PostgreSqlPlaceJournal(sent.client, {
            ownerGeneration: 0n,
            notifier,
          });
          const today = new PostgreSqlWorldCommandJournal(other, notifier);
          const advance = async (
            side: typeof provisioned,
            client: PostgreSqlClient,
            to: PostgreSqlPlaceJournal | PostgreSqlWorldCommandJournal,
            index: number,
          ) => {
            const ports = new PostgreSqlCommandOwner(client).behaviorPorts(side.authorization, {
              ...side.partition.target,
              spaceId: side.partition.route.spaceId,
            });
            return executeWorldCommand(
              commandRequest(
                side,
                advanceCommand(
                  world,
                  `learn-${index}`,
                  start + BigInt(index + 1) * 6n * HOUR,
                  null,
                ),
              ),
              { journal: to, ...ports },
            );
          };
          const learnedBy = (client: PostgreSqlClient) =>
            recordCommittedPerceptions(
              client,
              new PostgreSqlArtifactStore(client),
              committed.pop()!,
            );
          let changes = 0;
          for (let index = 0; index < 12; index += 1) {
            const loads = sent.loads();
            await advance(provisioned, raw, journal, index);
            // Told of the first changes, the owner reads them again with no batch refused.
            if (changes === 1) expect(sent.loads()).toBe(loads);
            const { learned } = await learnedBy(raw);
            await advance(expected, other, today, index);
            await learnedBy(other);
            if (learned === undefined) continue;
            changes += 1;
            if (changes === 1) journal.learnedChanged(learned);
          }
          expect(changes).toBeGreaterThan(2);
          // Not told of the later ones, it finds each batch refused by the version it read, once.
          expect(sent.loads()).toBeGreaterThan(1);
          expect(sent.lone()).toBe(0);
          expect(journal.actsWritten).toBe(12);
        }),
      );
      const [got, want] = [
        await written(truthOf(fixture)),
        await written(truthOf(expectedFixture)),
      ];
      expect(JSON.parse(got)).toEqual(JSON.parse(want));
      // Decisions did read what the actors had learned.
      expect(got).toContain("learned:belief:");
    });
  });
});
