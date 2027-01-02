// test-tier: 1
// test-seconds: 2
// test-claim: A sealed visitor receipt survives concurrent retries and stops answering when its original key is gone. Undo groups Talk without that key and late answers cannot revive it. Sealed confirmations, queued requests after restart and settled acts need that same key.
// test-reason: Exercises begin_command, membership RLS and immutable receipt storage across PostgreSQL connections.
import {
  ArtifactDecryptionError,
  type JournalExecuteRequest,
  WaitingActTakenBackError,
} from "@clockgrove/application";
import { CommandIdempotencyInvariantError, decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import {
  askForWorldAct,
  encodeRequest,
  PostgreSqlJournal,
  PostgreSqlPlayerJournalKeys,
  PostgreSqlWaitingActs,
  PostgreSqlWorldCommandJournal,
  readWaitedActs,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { journalRequest, openJournalDatabase } from "./journal-request.js";

it("authenticates the original player command before releasing a retry", async () => {
  const db = await openJournalDatabase(2);
  try {
    await db.truth(`INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal) VALUES ('tenant-j-a','town',true);
 INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id) VALUES ('tenant-j-a','town','live');
 INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 VALUES ('tenant-j-a','town','live','space-j-a','principal-j-a','member','persona',ARRAY['world-member'],ARRAY['runtime:world-command'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp())`);
    const ring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const fixture = journalRequest("a", "sealed", "public_scene", ["public_scene"], {
      bytes: "the hidden fern",
    });
    Object.assign(fixture.command.target, { worldId: "town", timelineId: "live", id: "town" });
    fixture.command.type = "visitor.say";
    Object.assign(fixture.authorityDecision, {
      worldId: "town",
      timelineId: "live",
      outcome: "deny",
      reasonCode: "not-authorized",
    });
    fixture.events = [];
    fixture.dispatches = [];
    const request = fixture as unknown as JournalExecuteRequest;
    const {
      authorization,
      command: { commandId },
      commandBytes,
    } = request;
    const first = db.clients[0]!;
    const journal = (index: number, keys = true) =>
      new PostgreSqlWorldCommandJournal(
        db.clients[index]!,
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        keys ? ring : undefined,
      );
    const submit = (index: number, input = request, keys = true) =>
      journal(index, keys).executeWorldCommand(input, () => {
        throw new Error("denied command reached kernel");
      });
    await expect(submit(0, request, false)).rejects.toMatchObject({ code: "42501" });
    expect(
      await db.truth(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='command-sealed'",
      ),
    ).toBe("0");
    const batch = (id: string) =>
      first.query(
        `SELECT clockgrove.commit_place_batch(
        '{"tenantId":"tenant-j-a","worldId":"town","timelineId":"live","partitionId":"partition-j-a",
          "spaceId":"space-j-a","streamId":"stream-j-a","generation":"1","revision":"0","headSequence":"0"}',
        jsonb_build_array(jsonb_build_object('commandId',$1::text,'commandType','visitor.say',
          'commandBytes',encode($2::bytea,'hex'),'visitor','{}'::jsonb,'by',0,'stableResult',null,'projectionDelta',null)),
        '{"callers":[{"principalId":"principal-j-a","privacyCeiling":{"version":1,"allowedCategories":["public_scene"]}}],
          "dispatches":[],"records":[]}', '[]')`,
        [id, commandBytes],
      );
    await expect(batch(commandId)).rejects.toMatchObject({ code: "CG041" });
    const [a, b] = await Promise.all([submit(0), submit(1)]);
    expect(a.outcome).toBe("rejected");
    expect(b).toEqual(a);
    await expect(batch(commandId)).rejects.toMatchObject({ code: "CG041" });
    expect(
      await db.truth(`SELECT command_sealed AND request_hash='sha256:'||encode(sha256(convert_to('the hidden fern','UTF8')),'hex')
 AND position(convert_to('the hidden fern','UTF8') IN command_bytes)=0 FROM clockgrove.command_receipts WHERE command_id='command-sealed'`),
    ).toBe("t");
    const reader = new PostgreSqlJournal(first, undefined, {}, ring);
    const read = () => reader.storedOutcome(authorization, commandId, commandBytes);
    const bytes = () => reader.storedCommandBytes(authorization, commandId);
    const question = {
      scope: {
        tenantId: authorization.tenantId,
        worldId: decodeOpaqueId("town", "WorldId"),
        timelineId: decodeOpaqueId("live", "TimelineId"),
        spaceId: decodeOpaqueId("space-j-a", "SpaceId"),
      },
      principalId: authorization.principalId,
      playerAccess: async () => ({ authorization, keys: ring }),
    };
    const decided = () => askForWorldAct(first, { ...question, commandId, commandBytes });
    expect(await decided()).toMatchObject({ receipt: { commandBytes, outcome: { result: a } } });
    await expect(
      askForWorldAct(first, { ...question, commandId, playerAccess: undefined }),
    ).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    await expect(
      askForWorldAct(first, {
        ...question,
        commandId,
        commandBytes,
        playerAccess: async () => ({
          authorization: {
            ...authorization,
            privacyCeiling: { version: 1, allowedCategories: [] },
          },
          keys: ring,
        }),
      }),
    ).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    expect(
      await askForWorldAct(first, { ...question, commandId, commandBytes: new Uint8Array([1]) }),
    ).not.toHaveProperty("receipt");
    expect(await bytes()).toEqual(commandBytes);
    expect((await read())?.result).toEqual(a);
    expect(
      await new PostgreSqlJournal(first).storedCommandBytes(authorization, commandId),
    ).toBeUndefined();
    await expect(
      submit(0, { ...request, commandBytes: new TextEncoder().encode("the hidden rose") }),
    ).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    await db.truth(`INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id) VALUES ('tenant-j-a','town','live');
      INSERT INTO clockgrove.timeline_partitions(tenant_id,world_id,timeline_id,partition_id,space_id,routing_epoch)
        VALUES ('tenant-j-a','town','live','partition-j-a','space-j-a',7);
      INSERT INTO clockgrove.streams(tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
        VALUES ('tenant-j-a','town','live','partition-j-a','space-j-a','stream-j-a');
      INSERT INTO clockgrove.partition_states(tenant_id,world_id,timeline_id,partition_id,space_id,revision,covered_head_sequence,simulation_time,document_version,document,document_hash,state_hash)
        VALUES ('tenant-j-a','town','live','partition-j-a','space-j-a',0,0,0,3,'[]',repeat('0',64),repeat('0',64))`);
    const pending = async (id: string, type: string, payload: object) => {
      const act = journalRequest("a", id, "public_scene", ["public_scene"]);
      Object.assign(act.command, { type, payload, target: request.command.target });
      if (id === "skip")
        Object.assign(act.command.attribution as object, {
          principalId: authorization.principalId,
        });
      act.authorityDecision.attribution = act.command.attribution;
      Object.assign(act.authorityDecision, { worldId: "town", timelineId: "live" });
      if (id === "talk" || id === "sound") {
        act.command.commandId = id === "talk" ? "guest-talk:1:said" : "guest-talk:2:said";
        act.authorityDecision.commandId = act.command.commandId;
        Object.assign(act.command.attribution as object, { personaId: "persona" });
      }
      act.events = [];
      act.dispatches = [];
      act.commandBytes = canonicalBytes({
        schemaVersion: 1,
        command: act.command,
        principalId: authorization.principalId,
      });
      const input = act as unknown as JournalExecuteRequest;
      await withClientTransaction(first, { authorization }, async () => {
        const sealedCommand = await new PostgreSqlPlayerJournalKeys(first, ring).prepareCommand(
          { ...authorization, worldId: input.command.target.worldId },
          input.command.commandId,
          input.commandBytes,
          false,
        );
        await first.query("SELECT clockgrove.begin_command($1,$2)", [
          input.commandBytes,
          encodeRequest(input, { visitor: true, aggregate: true, sealedCommand }),
        ]);
      });
      return input;
    };
    const talk = await pending("talk", "visitor.say", {
      actorId: "keeper",
      words: "the secret fern",
    });
    await pending("sound", "visitor.sound", {
      schemaVersion: 1,
      action: { kind: "knock", at: { kind: "character", characterId: "baker" } },
    });
    const join = await pending("entry", "visitor.join", {});
    const secret = await pending("secret", "visitor.act", { action: { kind: "game-orders" } });
    const queue = () =>
      new PostgreSqlWaitingActs(
        first,
        {
          ...authorization,
          principalId: decodeOpaqueId("system:world:town", "PrincipalId"),
        },
        question.scope,
        async () => ring,
      );
    const waiting = {
      commandId: join.command.commandId,
      principalId: authorization.principalId,
      personaId: "queued-persona",
      act: "play",
      takes: 1n,
      requestHash: "b".repeat(64),
      request: ["the hidden waiting iris"],
    };
    await expect(queue().enqueue(waiting, commandBytes)).rejects.toBeInstanceOf(
      CommandIdempotencyInvariantError,
    );
    const queued = await queue().enqueue(waiting, join.commandBytes);
    expect(queued).toEqual({ ...waiting, request: null });
    expect(await queue().add(waiting, join.commandBytes)).toBe(false);
    const fresh = { ...waiting, commandId: decodeOpaqueId("command-fresh", "CommandId") };
    expect(await queue().add(fresh, commandBytes)).toBe(true);
    expect(
      await db.truth(`SELECT count(*) FROM clockgrove.waiting_acts WHERE request ? 'sealed'
      AND request::text NOT LIKE '%hidden waiting iris%'`),
    ).toBe("2");
    const recovered = (await queue().read()).waiting;
    expect(recovered).toEqual([queued, { ...fresh, request: null }]);
    expect(await queue().resume(recovered[0]!)).toEqual(waiting);
    expect(await queue().resume(recovered[1]!)).toEqual(fresh);
    await db.truth(
      "UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE world_id='town'",
    );
    await expect(queue().resume(recovered[0]!)).rejects.toThrow("Waiting player unavailable");
    await db.truth("UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE world_id='town'");
    await db.truth(
      `UPDATE clockgrove.waiting_acts SET request=(SELECT request FROM clockgrove.waiting_acts WHERE command_id='command-entry') WHERE command_id='command-fresh'`,
    );
    await expect(queue().resume(recovered[1]!)).rejects.toBeInstanceOf(ArtifactDecryptionError);
    await queue().settle(fresh);
    await expect(queue().resume(recovered[1]!)).rejects.toBeInstanceOf(WaitingActTakenBackError);
    const skip = await pending("skip", "visitor.referee", { action: { kind: "undo" } });
    const keys = new PostgreSqlPlayerJournalKeys(first, ring);
    const player = { ...authorization, worldId: question.scope.worldId };
    const prepared = await withClientTransaction(first, { authorization }, () =>
      keys.sealDispatch(player, skip.command.commandId, "referee-prepared", {
        words: "the hidden ivy",
      }),
    );
    await db.truth(`INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
      SELECT tenant_id, 'decision-'||command_id, command_id,'allow','town','live',action_id,attribution,'{"principalId":"principal-j-a"}'
      FROM clockgrove.command_receipts WHERE status='pending';
      UPDATE clockgrove.command_receipts SET referee_dispatch=jsonb_build_object('principalId','principal-j-a',
        'prepared', CASE WHEN command_id='command-skip' THEN '${JSON.stringify(prepared)}'::jsonb END),character_dispatch='{"principalId":"principal-j-a"}' WHERE status='pending'`);
    expect(
      await db.truth(`SELECT string_agg(command_id||':'||entry||':'||secret,',' ORDER BY command_id)
      FROM clockgrove.undo_points WHERE timeline_id='live'`),
    ).toBe(
      "command-entry:true:false,command-secret:false:true,guest-talk:1:said:false:false,guest-talk:2:said:false:false",
    );
    expect(
      await db.truth(`SELECT sealed_undo = 'talk:' || encode(sha256(convert_to('guest-talk:1:said"keeper"','UTF8')),'hex')
      FROM clockgrove.command_receipts WHERE command_id='guest-talk:1:said'`),
    ).toBe("t");
    const answer = { ok: false, reason: "unavailable" } as const;
    await expect(journal(0, false).recordRefereeAnswer(talk, answer)).rejects.toThrow(
      "Missing referee dispatch",
    );
    await expect(
      journal(0).recordRefereeAnswer({ ...talk, commandBytes }, answer),
    ).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    await journal(0).recordRefereeAnswer(talk, answer);
    await journal(0).recordRefereeAnswer(talk, { gameCharacters: [], revision: "0" });
    const fields = JSON.parse(
      await db.truth(
        `SELECT jsonb_build_array(referee_answer,character_answer) FROM clockgrove.command_receipts WHERE command_id='guest-talk:1:said'`,
      ),
    );
    expect(fields).toEqual([{ sealed: expect.any(String) }, { sealed: expect.any(String) }]);
    await withClientTransaction(first, { authorization }, async () => {
      expect(
        await keys.openDispatch(player, talk.command.commandId, "character", fields[1]),
      ).toEqual({ gameCharacters: [], revision: "0" });
      await expect(
        keys.openDispatch(player, talk.command.commandId, "referee", fields[1]),
      ).rejects.toBeInstanceOf(ArtifactDecryptionError);
      await expect(
        keys.openDispatch(player, skip.command.commandId, "referee", fields[0]),
      ).rejects.toBeInstanceOf(ArtifactDecryptionError);
    });
    await journal(0).recordRefereeAnswer(skip, answer);
    await db.truth(`UPDATE clockgrove.command_receipts SET status='rejected', committed_at=statement_timestamp(),
      authority_decision_id='decision-command-skip',result='{"value":{"refusal":{"code":"confirmation-required","actHash":"iris"}}}'
      WHERE command_id='command-skip'`);
    const confirm = () =>
      askForWorldAct(first, {
        ...question,
        commandId: decodeOpaqueId("new-act", "CommandId"),
        commandBytes,
        words: true,
        confirm: skip.command.commandId,
      });
    expect(await confirm()).toMatchObject({
      pendingWords: {
        commandId: "command-skip",
        hash: "iris",
        prepared: { words: "the hidden ivy" },
        answer,
      },
    });
    const rebuild = () => askForWorldAct(first, { ...question, commandId: talk.command.commandId });
    const needed = () =>
      askForWorldAct(first, { ...question, neededCommandId: talk.command.commandId });
    const words = (bytes = talk.commandBytes) =>
      askForWorldAct(first, {
        ...question,
        commandId: talk.command.commandId,
        commandBytes: bytes,
        words: true,
      });
    expect(await rebuild()).toMatchObject({ receipt: { commandBytes: talk.commandBytes } });
    expect(await needed()).toMatchObject({
      needed: { commandBytes: talk.commandBytes, committed: false },
    });
    expect(await words()).toMatchObject({ pendingWords: { answer } });
    expect(await words(commandBytes)).not.toHaveProperty("pendingWords");
    await db.truth(`UPDATE clockgrove.command_receipts SET status='committed', committed_at=statement_timestamp(),
      authority_decision_id='decision-command-secret',result='{"receiptVersion":2,"events":[],"value":{"done":true},"projectionDelta":{}}'
      WHERE command_id='command-secret';
      INSERT INTO clockgrove.waiting_acts(tenant_id,world_id,timeline_id,space_id,command_id,principal_id,persona_id,act,takes,request_hash,settled_at)
      VALUES ('tenant-j-a','town','live','space-j-a','command-secret','principal-j-a','persona','play',1,repeat('a',64),statement_timestamp())`);
    const waited = () =>
      readWaitedActs(
        first,
        authorization,
        { ...question.scope, personaId: "persona" },
        async () => ring,
      );
    expect(await waited()).toMatchObject([
      {
        commandBytes: secret.commandBytes,
        settled: { outcome: { result: { value: { done: true } } } },
      },
    ]);
    await db.truth("DELETE FROM clockgrove.player_journal_keys WHERE world_id='town'");
    await expect(queue().resume(recovered[0]!)).rejects.toThrow("Waiting player unavailable");
    for (const retry of [decided, rebuild, needed, words, confirm, waited]) {
      await expect(retry()).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    }
    await db.truth(`UPDATE clockgrove.command_receipts SET status='committed',committed_at=statement_timestamp(),
        authority_decision_id='decision-'||command_id WHERE command_id IN ('guest-talk:1:said','guest-talk:2:said');
      SET session_replication_role = replica;
      INSERT INTO clockgrove.channel_bindings (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
        SELECT 'tenant-j-a','town','live','principal-j-a',actor,'default','aloud:'||actor FROM unnest(ARRAY['keeper','baker']) actor`);
    expect(
      await db.truth(`SELECT string_agg(clockgrove.act_of_turn(jsonb_populate_record(NULL::clockgrove.conversation_turn_fibers,
        '{"tenant_id":"tenant-j-a","world_id":"town","timeline_id":"live","principal_id":"principal-j-a","persona_id":"persona"}'::jsonb
        || jsonb_build_object('actor_id',actor,'session_id',actor,'message_id',msg))),',' ORDER BY msg,actor)
      FROM unnest(ARRAY['keeper','baker']) actor CROSS JOIN unnest(ARRAY['guest-talk:1','guest-talk:2']) msg`),
    ).toBe("baker/guest-talk:1,guest-talk:1:said,guest-talk:2:said,keeper/guest-talk:2");
    await expect(journal(0).recordRefereeAnswer(join, answer)).rejects.toBeInstanceOf(
      CommandIdempotencyInvariantError,
    );
    expect(
      await db.truth(
        "SELECT referee_answer IS NULL FROM clockgrove.command_receipts WHERE command_id='command-entry'",
      ),
    ).toBe("t");
    expect(await read()).toBeUndefined();
    expect(await bytes()).toBeUndefined();
    await expect(submit(0)).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    expect(await db.truth("SELECT count(*) FROM clockgrove.player_journal_keys")).toBe("0");
    const other = {
      ...request,
      command: { ...request.command, commandId: "command-second" },
      authorityDecision: {
        ...request.authorityDecision,
        commandId: "command-second",
        authorityDecisionId: "authority-second",
      },
    } as JournalExecuteRequest;
    const denied = {
      ...other,
      authorization: { ...authorization, privacyCeiling: { version: 1, allowedCategories: [] } },
      stableResult: { status: "denied", reasonCode: "not-authorized" },
    } as JournalExecuteRequest;
    const refused = await submit(0, denied, false);
    expect(refused).toMatchObject({ outcome: "rejected", value: denied.stableResult });
    expect(await submit(1, denied)).toEqual(refused);
    expect(
      await submit(1, {
        ...denied,
        command: request.command,
        authorityDecision: request.authorityDecision,
      }),
    ).toEqual(refused);
    expect(
      await db.truth(`SELECT command_sealed AND octet_length(command_bytes)=0
      AND status='rejected' AND outcome='deny' AND reason_code='not-authorized'
      FROM clockgrove.command_receipts JOIN clockgrove.authority_decisions USING (tenant_id,command_id)
      WHERE command_id='command-second'`),
    ).toBe("t");
    expect(await db.truth("SELECT count(*) FROM clockgrove.player_journal_keys")).toBe("0");
    await submit(0, {
      ...other,
      command: { ...other.command, commandId: "command-third" },
      authorityDecision: {
        ...other.authorityDecision,
        commandId: "command-third",
        authorityDecisionId: "authority-third",
      },
    } as JournalExecuteRequest);
    await expect(read()).rejects.toBeInstanceOf(ArtifactDecryptionError);
    await expect(submit(0)).rejects.toBeInstanceOf(ArtifactDecryptionError);
  } finally {
    await db.close();
  }
});
