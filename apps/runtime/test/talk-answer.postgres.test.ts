// test-tier: 1 (30s)
// test-reason: Uses the PostgreSQL journal of a private world.
// test-seconds: 5
// test-claim: All lines of a character's answer commit in one batch with their citations, or none if a later line is refused, the space stops or the player's words were taken back. A retry in the same exchange reads the sealed lines.
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { checkCaller, PostgreSqlPlaceJournal, residentLinesBefore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { withPlayAdmission } from "../src/play-caller.js";
import { PostgreSqlCommandOwner, type WorldCommandInput } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("saves a whole answer or leaves no line behind", async () => {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { target, route, sql, submit, identity, authorization, provisioned } =
      await visitorFixture(fixture);
    const { tenantId, worldId, timelineId } = target;
    await sql(
      `INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest) VALUES ('${tenantId}', '${worldId}', 'reader', false)`,
    );
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "talk",
      requestId: "talk",
      codeVersion: "test",
      protocolVersion: 1,
    });
    expect((await submit("join")).outcome).toBe("committed");
    await withClient(fixture.environment, async (client) => {
      const owner = new PostgreSqlCommandOwner(client);
      let attempted: readonly string[] = [];
      const journal = new PostgreSqlPlaceJournal(client, {
        ownerGeneration: 0n,
        testHooks: {
          beforeWrite: async (ids) => {
            attempted = ids;
          },
        },
      });
      const send = (
        key: string,
        type: string,
        payload: object,
        answerLines?: WorldCommandInput["answerLines"],
        alone = false,
      ) =>
        owner.submit(
          {
            scope,
            epochs: { routingEpoch: 0n, authorityEpoch: 0n },
            command: {
              ...advanceCommand(provisioned.world, key, 0n, null),
              type,
              payload: { schemaVersion: 1, ...payload },
            },
            ...(answerLines && { answerLines }),
          },
          context,
          () => 1700000000000n,
          0n,
          alone ? undefined : { journal },
        );
      const actorId = "beacon.master";
      const ask = async (digit: string) => {
        const id = `guest-talk:${digit.repeat(64)}`;
        expect(
          (await send(`${id}:said`, "visitor.say", { actorId, text: "Where is it?" })).outcome,
        ).toBe("committed");
        return id;
      };
      const claim = "Under the bed.";
      const words = "A visitor told me.";
      const answer = (id: string, speaker = actorId) =>
        send(`${id}:answer-0`, "visitor.answer", { actorId, text: claim }, [
          {
            id: `${id}:answer-1`,
            actorId: speaker,
            text: words,
            sources: [{ claim, words, way: "told", lines: [0] }],
          },
        ]);
      const written = async (id: string) =>
        JSON.parse(
          await sql(
            `SELECT json_build_array(
          (SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE '${id}:answer-%'),
          (SELECT count(*) FROM clockgrove.events WHERE event_type='VisitorSpeech' AND command_id LIKE '${id}:answer-%'))`,
          ),
        );

      const talkMessage = "first-turn";
      await sql(`INSERT INTO clockgrove_management.principals VALUES ('reader',NULL);
        INSERT INTO clockgrove_management.identity_links (issuer,subject,external_identity_id,principal_id)
        VALUES ('https://accounts.example','speaker','linked-reader','reader')`);
      const caller = await checkCaller(client, "https://accounts.example", "speaker", {
        scope,
        activity: "play",
        play: { app: true, work: 1, commandId: talkMessage },
      });
      expect(caller?.play?.preparation).toBeDefined();
      const said = `guest-talk:${"1".repeat(64)}`;
      // It crosses to its place's owner whole: a function would call back to a door that may be gone.
      expect(structuredClone(caller)).toEqual(caller);
      await withPlayAdmission({ token: [], caller: [["speaker", caller]] }, async () => {
        const prepare = (suffix: string, type: string, text: string) => {
          const command = advanceCommand(provisioned.world, said + suffix, 0n, null);
          return owner.prepareBuilt(
            scope,
            identity.principalId,
            command.commandId,
            ({ epochs, issuedAt }) => ({
              scope,
              epochs,
              command: {
                ...command,
                type,
                payload: { schemaVersion: 1, actorId, text },
                issuedAt: issuedAt ?? command.issuedAt,
              },
            }),
            { talkMessage },
          );
        };
        const player = () => prepare(":said", "visitor.say", "Where is it?");
        const resident = () => prepare(":answer-0", "visitor.answer", claim);
        expect((await player()).stored).toBeUndefined();
        await ask("1");
        expect((await resident()).stored).toBeUndefined();
        const before = journal.batches.length;
        expect((await answer(said)).outcome).toBe("committed");
        expect(journal.batches.slice(before)).toEqual([2]);
        expect(
          await sql(
            `SELECT payload #>> '{sources,0,saidIn,0}' FROM clockgrove.events WHERE command_id='${said}:answer-1' AND event_type='VisitorSpeech'`,
          ),
        ).toBe(`${said}:answer-0:event:0`);
        expect((await answer(said)).outcome).toBe("committed");
        expect(await written(said)).toEqual([2, 2]);

        // The first request lost its response. Both sides must now use their sealed fields.
        expect.soft((await player()).stored?.outcome).toBe("committed");
        expect.soft((await resident()).stored?.outcome).toBe("committed");
      });

      const refused = await ask("2");
      // Ask for both the exact words and the previous attribution, on the real wire.
      const partitionSequence = await sql(`SELECT partition_sequence FROM clockgrove.events
        WHERE command_id='${refused}:said' AND event_type='VisitorSpeech'`);
      await fixture.withLoopbackTransport(async (port) => {
        const executions: RoundTrip[] = [];
        const proxy = await distantDatabase(port, {
          delayMs: 20,
          sent: wire([], undefined, executions),
        });
        try {
          const prior = await withClient(
            {
              ...fixture.environment,
              PGPORT: String(proxy.port),
              PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
            },
            (connection) =>
              residentLinesBefore(
                connection,
                authorization,
                {
                  ...scope,
                  partitionId: route.partitionId,
                  partitionSequence: BigInt(partitionSequence),
                },
                actorId,
                [claim],
              ),
          );
          expect(prior.lines.map((line) => line.text)).toEqual([words, claim]);
          expect(prior.sourced.get(claim)).toEqual([`${said}:answer-0:event:0`]);
          expect(executions).toHaveLength(1);
        } finally {
          await proxy.close();
        }
      });
      expect((await answer(refused, "beacon.absent")).outcome).toBe("rejected");
      expect(await written(refused)).toEqual([0, 0]);

      const stopped = await ask("4");
      await sql(`INSERT INTO clockgrove.world_modes (tenant_id,world_id,timeline_id,space_id,mode,principal_id)
        VALUES ('${tenantId}','${worldId}','${timelineId}','${route.spaceId}','paused','reader')`);
      expect.soft((await answer(stopped)).outcome).toBe("rejected");
      expect.soft(await written(stopped)).toEqual([0, 0]);
      await sql("UPDATE clockgrove.world_modes SET mode='read_only'");
      expect(
        (await send(`${stopped}:answer-0`, "visitor.answer", { actorId, text: claim }, [], true))
          .outcome,
      ).toBe("rejected");
      expect(await written(stopped)).toEqual([0, 0]);
      await sql("UPDATE clockgrove.world_modes SET mode='active'");

      const undone = await ask("3");
      expect((await send("undo", "visitor.commons", { action: { kind: "undo" } })).outcome).toBe(
        "committed",
      );
      expect((await answer(undone)).outcome).toBe("rejected");
      expect(attempted).toEqual([`${undone}:answer-0`, `${undone}:answer-1`]);
      expect(await written(undone)).toEqual([0, 0]);
    });
  });
});
