// test-tier: 1
// test-seconds: 10
// test-claim: Fresh words can confirm a sealed warning and the player can still read games after the warned act settles.
// test-reason: Exercises the Worker prefetch and snapshot bindings with a real PostgreSQL receipt and keyring.
import { generateDataKey, sealArtifact, WebCryptoKeyring } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

it("confirms a sealed warning and reads games with a settled sealed act", async ({
  onTestFinished,
}) => {
  const words = "Smash the glass with the hammer.";
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("sealed-warning", true, undefined, {
    steadyWeather: true,
    refereeScript: {
      [words]: {
        kind: "act",
        act: { kind: "destroy", toolId: "beacon.hammer", targetId: "beacon.glass" },
      },
    },
  });
  const { token } = (await call("play_join")).value;
  const { outcome } = (await call("play_act", { token, words })).value;
  expect(outcome).toMatchObject({ code: "confirmation-required", confirm: expect.any(String) });

  // Encrypted births are still off. Install the on-disk envelopes independently
  // around the Worker's actual command, prepared decision and referee answer.
  const { environment, keyring } = fixture!;
  const sql = (query: string) => adminSql(environment, query);
  const row = JSON.parse(
    await sql(`SELECT row_to_json(r) FROM (SELECT tenant_id, target_address->>'worldId' AS world_id,
    attribution->>'principalId' AS player, command_id, encode(command_bytes,'hex') AS bytes,
    referee_dispatch->'prepared' AS prepared, referee_answer AS answer
    FROM clockgrove.command_receipts WHERE referee_answer IS NOT NULL) r`),
  );
  expect(row.command_id).toBe(outcome.confirm);
  const ring = await WebCryptoKeyring.fromJson(keyring);
  const key = await generateDataKey();
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const kek = ring.currentKekId;
  const wrapped = await ring.wrap(
    kek,
    key,
    encode(["player-journal-key", row.tenant_id, row.world_id, row.player, kek]),
  );
  const command = await sealArtifact(
    key,
    encode(["player-journal-command", row.command_id]),
    Buffer.from(row.bytes, "hex"),
  );
  const dispatch = async (field: string, value: unknown) => ({
    sealed: Buffer.from(
      await sealArtifact(
        key,
        encode(["player-journal-dispatch", row.command_id, field]),
        encode(value),
      ),
    ).toString("base64"),
  });
  await sql(`INSERT INTO clockgrove.player_journal_keys (tenant_id,world_id,principal_id,kek_id,wrapped_key)
    VALUES ('${row.tenant_id}','${row.world_id}','${row.player}','${kek}',decode('${Buffer.from(wrapped).toString("hex")}','hex'));
    SET session_replication_role = replica;
    UPDATE clockgrove.command_receipts SET command_sealed=true, command_bytes=decode('${Buffer.from(command).toString("hex")}','hex'),
      referee_dispatch=jsonb_set(referee_dispatch,'{prepared}','${JSON.stringify(await dispatch("referee-prepared", row.prepared))}'),
      referee_answer='${JSON.stringify(await dispatch("referee", row.answer))}'
      WHERE command_id='${row.command_id}'`);
  const confirmed = await call("play_act", { token, words, confirm: outcome.confirm });
  expect.soft(confirmed.value?.outcome, confirmed.text).toMatchObject({
    status: "committed",
    ruling: { reason: "The tool broke the target." },
  });
  await sql(`INSERT INTO clockgrove.waiting_acts
    (tenant_id,world_id,timeline_id,space_id,command_id,principal_id,persona_id,act,takes,request_hash,settled_at)
    SELECT tenant_id,target_address->>'worldId',target_address->>'timelineId',routed_space_id,
      command_id,attribution->>'principalId',attribution->>'personaId','play',1,repeat('a',64),statement_timestamp()
    FROM clockgrove.command_receipts WHERE command_id='${row.command_id}'`);
  const games = await call("play_games", { token });
  expect(games.value?.playing, games.text).toEqual([]);
});
