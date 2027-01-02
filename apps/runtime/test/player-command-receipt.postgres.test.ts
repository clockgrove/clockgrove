// test-tier: 1
// test-seconds: 2
// test-claim: A sealed visitor receipt survives concurrent retries and stops answering when its original key is gone.
// test-reason: Exercises begin_command, membership RLS and immutable receipt storage across PostgreSQL connections.
import { ArtifactDecryptionError, type JournalExecuteRequest } from "@clockgrove/application";
import { CommandIdempotencyInvariantError } from "@clockgrove/contracts";
import {
  PostgreSqlJournal,
  PostgreSqlWorldCommandJournal,
  WebCryptoKeyring,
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
    const submit = (index: number, input = request, keys = true) =>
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
      ).executeWorldCommand(input, () => {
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
    expect(await bytes()).toEqual(commandBytes);
    expect((await read())?.result).toEqual(a);
    expect(
      await new PostgreSqlJournal(first).storedCommandBytes(authorization, commandId),
    ).toBeUndefined();
    await expect(
      submit(0, { ...request, commandBytes: new TextEncoder().encode("the hidden rose") }),
    ).rejects.toBeInstanceOf(CommandIdempotencyInvariantError);
    await db.truth("DELETE FROM clockgrove.player_journal_keys WHERE world_id='town'");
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
