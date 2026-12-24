// test-tier: 0
// test-seconds: 20
// test-claim: Whoever brought a photo or recording, or the world's owner, really deletes it: the
//  desk is asked to erase the file as its sender's, the words are erased, a `visitor.withdrawn`
//  event the deleting caller caused takes the thing out, and nobody else can. Characters no longer
//  recall it, the prompts that quoted it are erased, also of a turn that ends later, their replies
//  stay, no table holds its words outside those replies, a look back or a branch doesn't show it,
//  and the notice says what deleting can't undo.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { broughtObjectId, type RuntimeAuthorizationContext } from "@clockgrove/application";
import type { ContextInspection, PrincipalId, RunWalk, TalkReceipt } from "@clockgrove/contracts";
import { PostgreSqlActorDocuments, withClientTransaction } from "@clockgrove/persistence";
import { decodeJwt, type JWK } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { fixture as deskFile, smallPhoto, startDesk } from "../../media-desk/test/recorded.js";
import { mediaDeskSigner, PostgreSqlMediaItems } from "../src/media-desk.js";
import { advanceCommand } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const SIGN = "A shop sign reads PLANTED-SIGN-4417";
const TAPE = "PLANTED-TAPE-9023, a voice counts the stairs";
// The runtime origin the harness gives the world, as which it signs to the desk.
const ORIGIN = "https://runtime.example.test";
const OTHER = "outsider-session-token";
const ed = ({ kty, crv, x, d }: JWK) => ({ kty, crv, x, ...(d && { d }) });

type Sql = (statement: string) => Promise<string>;
const holding = async (sql: Sql, needle: string) => {
  const found = await sql(`CREATE OR REPLACE FUNCTION pg_temp.hits(needle text) RETURNS text
    LANGUAGE plpgsql AS $$ DECLARE t record; n bigint; hits text := ''; BEGIN
    FOR t IN SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'
      ORDER BY table_name LOOP
      EXECUTE format('SELECT count(*) FROM %I.%I x WHERE strpos(x::text, $1) > 0
        OR strpos(x::text, encode(convert_to($1, ''UTF8''), ''hex'')) > 0',
        t.table_schema, t.table_name) INTO n USING needle;
      IF n > 0 THEN hits := hits || t.table_name || ' '; END IF;
    END LOOP;
    RETURN 'hits:' || hits; END $$;
    SELECT pg_temp.hits('${needle}')`);
  return /hits:(.*)/u.exec(found)![1]!.trim();
};

it("deletes a brought thing for its bringer and for the world's owner, and characters forget it", async () => {
  // The real desk, behind a loopback that passes on the world's requests and may be down.
  const desk = await startDesk("clear", {
    describer: {
      maxCostMicrousd: () => 0,
      describe: async () => ({ text: SIGN, costMicrousd: 0 }),
    },
    transcriber: {
      maxCostMicrousd: () => 0,
      transcribe: async () => ({ text: TAPE, costMicrousd: 0 }),
    },
  });
  onTestFinished(() => desk.close());
  const config = { worldKey: desk.worldSigningKey, deskKey: desk.tickets.deskPublicKey };
  const signer = mediaDeskSigner({ url: desk.url, ...config }, ORIGIN);
  const erased: unknown[] = [];
  let down = false;
  const server = createServer(async (request, response) => {
    const { authorization } = request.headers;
    const answer = down
      ? Response.json({ error: "store" }, { status: 503 })
      : await fetch(`${desk.url}${request.url}`, {
          method: "POST",
          headers: { authorization: authorization! },
        });
    if (answer.status === 200) erased.push(decodeJwt(authorization!.slice(7)));
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };

  await runNativeWorldOwnerJourney(
    "fixture+recordings",
    async (owner) => {
      const { sql } = owner;
      const { tenantId, worldId, timelineId } = owner.scope;
      const ceiling =
        '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}';
      // The bringer holds no right of the owner's; the other member is given it only later on.
      await sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling='${ceiling}', grants=ARRAY(
          SELECT DISTINCT unnest(array_remove(grants,'runtime:world-repair')||ARRAY['runtime:world-observe',
            'runtime:world-command','runtime:world-inspect','runtime:world-author'])) WHERE principal_id='principal-runtime';
        INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
          SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants ON CONFLICT DO NOTHING;
        INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','member-outsider','persona-outsider',roles,
            ARRAY['runtime:world-observe','runtime:world-command'],'${ceiling}',now()
          FROM clockgrove.world_memberships WHERE principal_id='principal-runtime' AND space_id='${owner.scope.spaceId}'`);
      // A move names the revision it acts on; the other visitor commands name none.
      const revisionFor = async (type: string) =>
        type === "visitor.mobility"
          ? BigInt(
              await sql(
                `SELECT revision FROM clockgrove.partition_states WHERE space_id='${owner.scope.spaceId}'`,
              ),
            )
          : null;
      const send = async (key: string, type: string, fields: object = {}, credential?: string) =>
        owner.submit(
          {
            ...advanceCommand(owner.world, key, 0n, await revisionFor(type)),
            type,
            payload: { schemaVersion: 1, ...fields },
          },
          {},
          credential,
        );
      const submit = async (...args: Parameters<typeof send>) => {
        const result = await send(...args);
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      };
      const post = (path: string, fields: object = {}, credential?: string) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, credential);
      const erase = async (fields: object, credential?: string) => {
        const { status, body } = await post("/v1/runtime/media/erase", fields, credential);
        return { status, body };
      };
      const withdrawals = async () =>
        JSON.parse(
          await sql(`SELECT coalesce(json_agg(json_build_object('thing',payload->>'objectId',
              'item',payload->>'mediaId','by',payload->>'by','who',principal_id,'command',command_id)
              ORDER BY partition_sequence),'[]') FROM clockgrove.events WHERE event_type='visitor.withdrawn'`),
        ) as Record<string, string>[];
      const words = async (item: string) =>
        (
          await sql(
            `SELECT state||'|'||coalesce(words,'-') FROM clockgrove.media_desk_items WHERE item_id='${item}'`,
          )
        ).trim();
      const shownIn = async (path: string, fields: object = {}) => {
        const { status, body } = await post(path, fields);
        expect(status, JSON.stringify(body)).toBe(200);
        return JSON.stringify(body);
      };

      await submit("join", "visitor.join");
      await submit("north", "visitor.move", { exit: "north" });
      // Sent through the desk's own intake, which keeps the file and signs the receipt.
      const passed = async (kind: "photo" | "sound", file: Uint8Array) => {
        const sender = "principal-runtime" as PrincipalId;
        const filters = { violence: false, hate: false, words: null };
        const world = { tenantId, worldId };
        const ticket = await signer.ticket(
          ...([world, sender, kind, "invited", "file", filters, randomUUID()] as const),
        );
        const sent = await fetch(`${desk.url}/intake`, {
          method: "POST",
          headers: { authorization: `Bearer ${ticket}` },
          body: new Uint8Array(file),
        });
        const { receipt: signed } = (await sent.json()) as { receipt: string };
        const receipt = await signer.receipt(world, signed, sender);
        const authorization = {
          tenantId,
          principalId: sender,
          privacyCeiling: JSON.parse(ceiling),
        } as unknown as RuntimeAuthorizationContext;
        const scope = owner.scope as unknown as Parameters<PostgreSqlMediaItems["keep"]>[1];
        await owner.withSqlClient((client) =>
          new PostgreSqlMediaItems(client).keep(authorization, scope, receipt, "kept"),
        );
        expect(desk.items.has(receipt.item)).toBe(true);
        return receipt.item;
      };
      const [photo, sound] = [
        await passed("photo", await smallPhoto()),
        await passed("sound", deskFile("voice-memo.m4a")),
      ];
      const [print, cassette] = [broughtObjectId(photo), broughtObjectId(sound)];
      await submit("bring-photo", "visitor.bring", { item: photo });
      await submit("bring-sound", "visitor.bring", { item: sound });
      await submit("drop-photo", "visitor.mobility", { action: { kind: "drop", objectId: print } });
      await submit("show", "visitor.play", { target: print });
      await submit("play", "visitor.play", { target: cassette });
      const passes = `/scene/perception-passes?${new URLSearchParams(owner.scope)}`;
      expect((await owner.request(passes, null)).status).toBe(200);

      let asked = 0;
      const ask = async (actorId: string) => {
        const created = await post("/v1/runtime/conversations/create", { actorId });
        const { sessionId } = created.body as { sessionId: string };
        asked += 1;
        const talk = await post("/v1/runtime/talk", {
          sessionId,
          messageId: `ask-${asked}`,
          text: "What do you remember of the beacon?",
        });
        expect(talk.status, JSON.stringify(talk.body)).toBe(200);
        const { manifest } = (await post("/v1/runtime/context/inspect", { sessionId, turn: 1 }))
          .body as ContextInspection;
        const run = async () =>
          ((await post("/v1/runtime/runs/inspect", { runId: manifest.runId })).body as RunWalk)
            .runs[0];
        const prompt = async () => (await run())?.prompt?.text;
        const said = async () =>
          JSON.stringify((await post("/v1/runtime/conversations/read", { sessionId })).body);
        const { reply } = talk.body as TalkReceipt;
        return { sessionId, runId: manifest.runId, reply: reply.text, prompt, said };
      };
      const keeper = await ask("beacon.master");
      const pilot = await ask("beacon.pilot");
      expect(await keeper.prompt()).toContain(SIGN);
      expect(await pilot.prompt()).toContain(SIGN);
      expect(await pilot.prompt()).toContain(TAPE);
      expect(keeper.reply).toContain(SIGN);
      // The keeper's turn wrote the words into notes it had, and into new ones of its own.
      const notes = `sessions/${keeper.sessionId}/summary.md`;
      const write = async (changeSetId: string, proposer: object, operations: object[]) => {
        const change = {
          ...{ tenantId, worldId, timelineId, changeSetId, proposer, operations },
          actorId: "beacon.master",
          principalId: "principal-runtime",
          personaId: null,
        } as unknown as Parameters<PostgreSqlActorDocuments["apply"]>[0];
        const authorization = {
          tenantId,
          principalId: "principal-runtime",
          privacyCeiling: JSON.parse(ceiling),
        } as unknown as RuntimeAuthorizationContext;
        const outcome = await owner.withSqlClient((client) =>
          withClientTransaction(client, { authorization }, () =>
            new PostgreSqlActorDocuments(client).apply(change),
          ),
        );
        expect(outcome).toMatchObject({ status: "committed" });
      };
      const context = "working-context.md";
      const writing = { kind: "model", runId: keeper.runId, sessionId: keeper.sessionId };
      await write("own", { kind: "operator" }, [
        { op: "create", path: context, content: "Keep the lamp lit." },
      ]);
      await write("noted", writing, [
        { op: "patch", path: context, expectedVersion: 1, content: `Remember: ${SIGN}` },
        { op: "create", path: notes, content: SIGN },
      ]);
      const documents = async () =>
        (
          await sql(`SELECT string_agg(document.path||'='||version.state||':'||version.content, E'\n' ORDER BY document.path DESC)
            FROM clockgrove.actor_documents AS document JOIN clockgrove.actor_document_versions AS version
              ON (version.tenant_id,version.document_id,version.version)=(document.tenant_id,document.document_id,document.current_version)
            WHERE document.actor_id='beacon.master' AND document.path IN ('${context}','${notes}')`)
        ).trim();
      expect(await holding(sql, SIGN)).toBe("actor_document_versions media_desk_items");
      // What a rebuild of the characters' memories writes, and the memories that name the thing.
      const memories = async (thing: string) =>
        (
          await sql(`SELECT set_config('app.tenant_id','${tenantId}',false), set_config('app.principal_id','principal-runtime',false);
            WITH kept AS (SELECT event_id FROM clockgrove.cognitive_search), rebuilt AS (SELECT event_id FROM clockgrove.cognitive_search_journal)
            SELECT 'about '||(SELECT count(*) FROM kept JOIN clockgrove.cognitive_events AS own USING (event_id)
                WHERE own.payload->'participants' ? '${thing}')||', differing '||
              (SELECT count(*) FROM (TABLE kept EXCEPT TABLE rebuilt) AS a)+(SELECT count(*) FROM (TABLE rebuilt EXCEPT TABLE kept) AS b)
              ||', others '||((SELECT count(*) FROM kept) > 0)`)
        )
          .trim()
          .split("\n")
          .at(-1)!;
      // A belief that cites the keeper's perception of the photo, indexed as the pass indexes one.
      await sql(`SELECT set_config('app.tenant_id','${tenantId}',false), set_config('app.principal_id','principal-runtime',false);
        CREATE TEMP TABLE drawn AS SELECT * FROM clockgrove.cognitive_events
          WHERE event_type='EpisodeRecorded' AND actor_id='beacon.master' AND payload->'participants' ? '${print}' LIMIT 1;
        UPDATE drawn SET payload=jsonb_build_object('beliefId','drawn','revision',1,'status','active','confidence',5000,
            'proposition',jsonb_build_object('subject','shop','relation','sells','object','rope'),
            'provenance',payload->'provenance','episodeId',payload->>'episodeId'),
          event_id='drawn-belief', event_type='BeliefRevised',
          actor_sequence=1+(SELECT max(actor_sequence) FROM clockgrove.cognitive_events WHERE actor_id='beacon.master');
        INSERT INTO clockgrove.cognitive_events SELECT * FROM drawn;
        INSERT INTO clockgrove.cognitive_search (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,
            source_kind,source_id,revision,epistemic,content,byte_length,source_hash,principal_id)
          SELECT tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
            revision,epistemic,content,byte_length,source_hash,principal_id
          FROM clockgrove.cognitive_search_journal WHERE event_id='drawn-belief'`);
      const drawn = () =>
        sql("SELECT count(*) FROM clockgrove.cognitive_search WHERE event_id='drawn-belief'");
      expect((await drawn()).trim()).toBe("1");
      expect(await memories(print)).toMatch(/^about [1-9]\d*, differing 0, others true$/u);
      const flashback = () => shownIn("/v1/runtime/flashback", { commandId: "drop-photo" });
      const revision = await sql("SELECT max(partition_sequence) FROM clockgrove.events");
      const journal = async (timelineId = owner.scope.timelineId) => {
        const answer = await owner.request("/v1/runtime/journal", {
          schemaVersion: 1,
          ...owner.scope,
          timelineId,
          replayTo: revision.trim(),
        });
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        return (answer.body as { replay: { stateHash: string; entities: { objectId: string }[] } })
          .replay;
      };
      const recorded = await journal();
      expect(JSON.stringify(recorded.entities)).toContain(print);
      expect(await flashback()).toContain(print);
      const { branchTimelineId } = await forkAsFixtureMember(owner, "before-deletion");
      const branch = { timelineId: branchTimelineId };
      expect(await shownIn("/v1/runtime/scene", branch)).toContain(print);

      // Another member learns nothing of it and can't take it out; its bringer can't by the command
      // alone, while the desk still keeps it.
      const missing = { status: 404, body: { error: "media_item_not_found" } };
      expect(await erase({ item: photo }, OTHER)).toEqual(missing);
      expect(await erase({ thing: print }, OTHER)).toEqual(missing);
      const refusal = (result: { body: unknown }) =>
        /"code",\["string","([a-z-]+)"/u.exec(JSON.stringify(result.body))?.[1];
      expect(refusal(await send("early", "visitor.withdraw", { thing: print }))).toBe(
        "unavailable",
      );
      // While the desk can't confirm, all of it stays.
      down = true;
      expect(await erase({ thing: print })).toEqual({
        status: 502,
        body: { error: "media_desk_unreachable" },
      });
      expect(await words(photo)).toBe(`kept|${SIGN}`);
      expect(await withdrawals()).toEqual([]);
      down = false;

      // A turn still running when the photo is deleted is scrubbed when it ends.
      const [status, turn] = (
        await sql(
          `SELECT status||'|'||turn FROM clockgrove.agent_runs WHERE run_id='${pilot.runId}'`,
        )
      )
        .trim()
        .split("|");
      await sql(
        `ALTER TABLE clockgrove.agent_runs DISABLE TRIGGER USER;
         UPDATE clockgrove.agent_runs SET status='running', ended_at=NULL, turn=NULL WHERE run_id='${pilot.runId}';
         ALTER TABLE clockgrove.agent_runs ENABLE TRIGGER USER`,
      );
      expect(await erase({ thing: print })).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(erased).toMatchObject([{ item: photo, sub: "principal-runtime" }]);
      expect([desk.items.has(photo), desk.items.has(sound)]).toEqual([false, true]);
      expect(await words(photo)).toBe("erased|-");
      const first = {
        thing: print,
        item: photo,
        by: "bringer",
        who: "principal-runtime",
        command: expect.stringMatching(/^media-withdraw:[0-9a-f]{64}$/u),
      };
      expect(await withdrawals()).toEqual([first]);
      expect(await keeper.prompt()).toBeNull();
      expect(await pilot.prompt()).toContain(SIGN);
      await sql(
        `SELECT set_config('app.tenant_id','${owner.scope.tenantId}',false), set_config('app.principal_id','principal-runtime',false);
         UPDATE clockgrove.agent_runs SET status='${status}', ended_at=now(), turn=${turn} WHERE run_id='${pilot.runId}'`,
      );
      expect(await pilot.prompt()).toBeNull();
      // Notes that were there before go back to what they said; the turn's own are emptied.
      expect(await documents()).toBe(`${context}=active:Keep the lamp lit.\n${notes}=archived:`);
      expect(await memories(print)).toBe("about 0, differing 0, others true");
      expect((await drawn()).trim()).toBe("0");
      expect(await memories(cassette)).toMatch(/^about [1-9]/u);
      // Asked again, there is nothing left to delete, and nothing is recorded twice.
      expect(await erase({ thing: print })).toEqual(missing);
      expect(await withdrawals()).toEqual([first]);

      // The words are in no table, and each erased prompt's sealed bytes are gone with its text; what
      // a character already said stays.
      expect(await holding(sql, SIGN)).toBe("");
      expect(
        await sql(`SELECT count(*) > 1, bool_and(kept.inline_content IS NULL AND kept.erased_at IS NOT NULL)
          FROM clockgrove.artifact_references AS kept WHERE kept.artifact_id IN (
            SELECT prompt_artifact_id FROM clockgrove.agent_runs WHERE run_id IN ('${keeper.runId}','${pilot.runId}')
            UNION SELECT input_artifact_id FROM clockgrove.run_steps
              WHERE run_id IN ('${keeper.runId}','${pilot.runId}') AND kind='model_attempt')`),
      ).toMatch(/^t\W+t\s*$/u);
      expect(await keeper.said()).toContain(SIGN);
      const later = await ask("beacon.master");
      expect(later.reply).not.toContain("photograph a visitor brought");
      expect(await later.prompt()).not.toContain(print);

      // No view of the past or of a branch shows it, though the record's own state is unchanged.
      expect(await shownIn("/v1/runtime/scene")).not.toContain(print);
      expect(await shownIn("/v1/runtime/scene", branch)).not.toContain(print);
      expect(JSON.stringify(JSON.parse(await flashback()).frames)).not.toContain(print);
      const after = await journal();
      expect(JSON.stringify(after.entities)).not.toContain(print);
      expect(JSON.stringify(after.entities)).toContain(cassette);
      expect(after.stateHash).toBe(recorded.stateHash);

      // The world's owner deletes what another player brought; the desk knows it as its sender's.
      await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-repair')
        WHERE principal_id='principal-outsider'`);
      expect(await erase({ thing: cassette }, OTHER)).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(erased.slice(1)).toMatchObject([{ item: sound, sub: "principal-runtime" }]);
      expect(desk.items.has(sound)).toBe(false);
      expect(await words(sound)).toBe("erased|-");
      expect((await withdrawals())[1]).toMatchObject({
        thing: cassette,
        by: "owner",
        who: "principal-outsider",
      });

      // A file and words erased whose withdrawal was lost: deleting again only takes the thing out.
      const lost = await passed("photo", await smallPhoto());
      await submit("bring-lost", "visitor.bring", { item: lost });
      await sql(
        `UPDATE clockgrove.media_desk_items SET state='erased', words=NULL WHERE item_id='${lost}'`,
      );
      expect(await erase({ item: lost })).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(erased).toHaveLength(2);
      expect(await withdrawals()).toHaveLength(3);

      const { notice } = (await post("/v1/runtime/media/status")).body as {
        notice: { deleting: string };
      };
      for (const said of [
        "copies in your own messages or saved by you",
        "a line a character has already said about it",
        "your saved chat until it ends",
      ])
        expect(notice.deleting).toContain(said);
    },
    {
      referenceModel: true,
      mediaDesk: {
        desk: { url: `http://127.0.0.1:${port}`, publicKey: ed(config.deskKey) },
        signingKey: ed(config.worldKey),
      },
    },
  );
});
