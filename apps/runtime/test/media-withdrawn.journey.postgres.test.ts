// test-tier: 0
// test-seconds: 20
// test-claim: Whoever brought a photo or recording, or the world's owner, really deletes it: the
//  desk is asked to erase the file as its sender's, the words are erased, a `visitor.withdrawn`
//  event the deleting caller caused takes the thing out, and nobody else can. Characters no longer
//  recall it or decide by it, the prompts that quoted it are erased, also a running turn's, one no
//  turn claimed and one that quoted a reply or its sources, their replies stay, no table holds its words outside
//  those replies, every line those turns noted goes and no other line does, one said twice included,
//  a turn committing what an earlier attempt left finishes, a look back or a branch doesn't show it,
//  one brought while the desk is asked or only on a branch is deleted too, an owner demoted meanwhile
//  completes it, and the notice says what deleting can't undo.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  broughtObjectId,
  createPartitionSnapshot,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { ContextInspection, PrincipalId, RunWalk, TalkReceipt } from "@clockgrove/contracts";
import {
  PostgreSqlActorDocuments,
  PostgreSqlArtifactStore,
  PostgreSqlSnapshotStore,
  readTimelineLearnedCognition,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeJwt, type JWK } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { fixture as deskFile, smallPhoto, startDesk } from "../../media-desk/test/recorded.js";
import { mediaDeskSigner, PostgreSqlMediaItems } from "../src/media-desk.js";
import { fixtureIssuer } from "./living-hall-fixture.js";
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
  // What happens in the world while the desk is asked to erase.
  let meanwhile = async () => {};
  const server = createServer(async (request, response) => {
    const { authorization } = request.headers;
    await meanwhile();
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
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','member-outsider','persona-outsider',ARRAY['player'],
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
      const send = async (key: string, type: string, fields: object = {}, line = timelineId) => {
        const command = advanceCommand(owner.world, key, 0n, await revisionFor(type));
        return owner.submit(
          {
            ...command,
            target: { ...command.target, timelineId: line as typeof command.target.timelineId },
            type,
            payload: { schemaVersion: 1, ...fields },
          },
          { timelineId: line },
        );
      };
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
      // A branch takes commands only from a snapshot, with no rule pass outstanding.
      const partitionId = (
        await sql(
          `SELECT partition_id FROM clockgrove.timeline_partitions WHERE space_id='${owner.scope.spaceId}'`,
        )
      ).trim();
      await owner.withSqlClient((client) =>
        createPartitionSnapshot(
          {
            tenantId,
            principalId: `system:world:${worldId}`,
            privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          } as unknown as RuntimeAuthorizationContext,
          { ...owner.scope, partitionId } as unknown as Parameters<
            typeof createPartitionSnapshot
          >[1],
          {
            snapshots: new PostgreSqlSnapshotStore(client),
            artifacts: new PostgreSqlArtifactStore(client),
          },
        ),
      );
      const trial = await forkAsFixtureMember(owner, "trial");
      // Sent through the desk's own intake, which keeps the file and signs the receipt.
      const passed = async (kind: "photo" | "sound", file: Uint8Array) => {
        const sender = "principal-runtime" as PrincipalId;
        const filters = { violence: false, hate: false, words: null };
        const world = { tenantId, worldId };
        const request = await signer.intake(
          ...([world, sender, kind, "invited", "file", filters, randomUUID()] as const),
        );
        const sent = await fetch(`${desk.url}/intake`, {
          method: "POST",
          headers: { authorization: `Bearer ${request}` },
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
      const promptOf = async (runId: string) =>
        ((await post("/v1/runtime/runs/inspect", { runId })).body as RunWalk).runs[0]?.prompt?.text;
      let asked = 0;
      const ask = async (actorId: string, named?: string) => {
        const created = await post("/v1/runtime/conversations/create", { actorId });
        const { sessionId } = created.body as { sessionId: string };
        asked += 1;
        const talk = await post("/v1/runtime/talk", {
          sessionId,
          messageId: named ?? `ask-${asked}`,
          text: "What do you remember of the beacon?",
        });
        expect(talk.status, JSON.stringify(talk.body)).toBe(200);
        const { manifest } = (await post("/v1/runtime/context/inspect", { sessionId, turn: 1 }))
          .body as ContextInspection;
        const prompt = () => promptOf(manifest.runId);
        const said = async () =>
          JSON.stringify((await post("/v1/runtime/conversations/read", { sessionId })).body);
        const { reply } = talk.body as TalkReceipt;
        return { sessionId, runId: manifest.runId, reply: reply.text, prompt, said };
      };
      // A turn before anyone saw the photo; its sender chose a message id that ends as a prompt's does.
      const early = await ask("beacon.master", `note:prompt:run-${randomUUID()}`);
      await submit("show", "visitor.play", { target: print });
      await submit("play", "visitor.play", { target: cassette });
      const passes = `/scene/perception-passes?${new URLSearchParams(owner.scope)}`;
      expect((await owner.request(passes, null)).status).toBe(200);

      const keeper = await ask("beacon.master");
      const pilot = await ask("beacon.pilot");
      expect(await keeper.prompt()).toContain(SIGN);
      expect(await pilot.prompt()).toContain(SIGN);
      expect(await pilot.prompt()).toContain(TAPE);
      expect(keeper.reply).toContain(SIGN);
      // The chat goes on: the next turn's prompt quotes the reply.
      const goOn = async (text = "How is the weather?") => {
        asked += 1;
        const talk = await post("/v1/runtime/talk", {
          sessionId: keeper.sessionId,
          messageId: `ask-${asked}`,
          text,
        });
        expect(talk.status, JSON.stringify(talk.body)).toBe(200);
        return (
          await sql(
            `SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id='ask-${asked}'`,
          )
        ).trim();
      };
      const chatted = await goOn();
      expect(await promptOf(chatted)).toContain(SIGN);
      // Asked how it knows, it says the words again from the reply's sources, whatever its context
      // had room for: this one's is left with no message.
      const sourced = await goOn("How do you know?");
      expect((await keeper.said()).split(SIGN).length).toBeGreaterThan(2);
      await sql(`SET session_replication_role=replica;
        UPDATE clockgrove.context_manifests SET entries=(SELECT jsonb_agg(entry)
          FROM jsonb_array_elements(entries) AS entry WHERE entry->>'source'<>'message') WHERE run_id='${sourced}'`);
      // A prompt stored for a turn that another claim overtook, so no run names it.
      const unclaimed = `${keeper.sessionId}:prompt:run-${randomUUID()}`;
      await sql(`INSERT INTO clockgrove.artifact_references SELECT (jsonb_populate_record(kept,
          jsonb_build_object('artifact_id','${unclaimed}'))).* FROM clockgrove.artifact_references AS kept
        JOIN clockgrove.agent_runs AS run ON run.prompt_artifact_id=kept.artifact_id WHERE run.run_id='${keeper.runId}'`);
      // What a judge made of a reply's sentences, those left out too, is kept under the turn's run.
      const verdicts = `${keeper.sessionId}:verdicts:${keeper.runId}:${randomUUID()}`;
      await sql(`INSERT INTO clockgrove.artifact_references SELECT (jsonb_populate_record(kept,
          jsonb_build_object('artifact_id','${verdicts}'))).* FROM clockgrove.artifact_references AS kept
        WHERE kept.artifact_id='${unclaimed}'`);
      const learned = async () => {
        const authorization = {
          tenantId,
          principalId: "principal-runtime",
          privacyCeiling: JSON.parse(ceiling),
        } as unknown as RuntimeAuthorizationContext;
        const scope = owner.scope as unknown as Parameters<typeof readTimelineLearnedCognition>[2];
        const known = await owner.withSqlClient((client) =>
          readTimelineLearnedCognition(client, authorization, scope, ["beacon.master"]),
        );
        return JSON.stringify(known, (_, value) =>
          typeof value === "bigint" ? value.toString() : value,
        );
      };
      expect(await learned()).toContain(print);
      // Lines are followed by the turn that wrote them, never by what they say. The keeper's turn read
      // the words, so all it noted goes, also from its archived notes. The early turn never did, so its
      // line about a photo stays, and so does one it wrote anew after the keeper's was taken out.
      const notes = `sessions/${keeper.sessionId}/summary.md`;
      const write = async (
        changeSetId: string,
        proposer: object,
        operations: object[],
        actorId = "beacon.master",
      ) => {
        const change = {
          ...{ tenantId, worldId, timelineId, changeSetId, proposer, operations },
          actorId,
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
      const by = ({ runId, sessionId }: { runId: string; sessionId: string }) => ({
        kind: "model",
        runId,
        sessionId,
      });
      const operator = { kind: "operator" };
      const patch = (expectedVersion: number, ...lines: string[]) => [
        { op: "patch", path: context, expectedVersion, content: lines.join("\n") },
      ];
      const lamp = "Keep the lamp lit.";
      const [common, plan, rope] = ["It is what it is.", "Meet the pilot at dawn.", "Buy rope."];
      const pier = "Ask who took the photo of the pier.";
      await write("own", operator, [{ op: "create", path: context, content: lamp }]);
      await write("noted", by(keeper), [
        ...patch(1, common, plan, rope),
        { op: "create", path: notes, content: `${SIGN}\n${common}\n${plan}` },
      ]);
      await write("trimmed", operator, patch(2, common, plan));
      await write("again", by(early), patch(3, common, plan, rope, pier));
      await write("tidied", operator, [{ op: "archive", path: notes, expectedVersion: 1 }]);
      // The pilot's turn replaced a long note, and an operator then wrote more beside what it said: the
      // two notes together are longer than one version may be.
      const [long, longer] = ["n".repeat(2_500), "m".repeat(6_000)];
      const pilots = (id: string, who: object, operations: object[]) =>
        write(id, who, operations, "beacon.pilot");
      await pilots("long", operator, [{ op: "create", path: context, content: long }]);
      await pilots("retold", by(pilot), patch(1, TAPE));
      await pilots("longer", operator, patch(2, TAPE, longer));
      // A marked turn repeats a line the note already had, and an operator takes the repeat out: the
      // line that is left is the operator's own.
      const packer = await ask("beacon.pilot");
      const list = `sessions/${packer.sessionId}/summary.md`;
      const home = "Go home.";
      const edit = (expectedVersion: number, ...lines: string[]) => [
        { op: "patch", path: list, expectedVersion, content: lines.join("\n") },
      ];
      await pilots("list", operator, [{ op: "create", path: list, content: `${rope}\n${home}` }]);
      await pilots("repeated", by(packer), edit(1, rope, home, rope));
      await pilots("unrepeated", operator, edit(2, rope, home));
      const lists = async () =>
        (
          await sql(`SELECT string_agg(replace(version.content, E'\n', '/'), '|' ORDER BY version.version)
            FROM clockgrove.actor_documents AS document JOIN clockgrove.actor_document_versions AS version
              USING (tenant_id,document_id) WHERE document.path='${list}'`)
        ).trim();
      expect(await lists()).toBe(`${rope}/${home}|${rope}/${home}/${rope}|${rope}/${home}`);
      // Which of two like lines an edit carried on, and where a moved one came from.
      const from = async (before: string, told: string, after: string) =>
        (
          await sql(`SELECT clockgrove.carried_lines('{${before}}','{${told}}','{${after}}')`)
        ).trim();
      expect(await from("rope,home,rope", "f,f,t", "home,rope")).toBe("{2,3}");
      expect(await from("rope,rope", "t,f", "rope")).toBe("{2}");
      expect(await from("sign,home", "t,f", "home,sign,new")).toBe("{2,1,NULL}");
      const pilotsNotes = async () =>
        (
          await sql(`SELECT string_agg(version.content, '|' ORDER BY version.version) FROM clockgrove.actor_documents AS document
            JOIN clockgrove.actor_document_versions AS version USING (tenant_id,document_id)
            WHERE document.actor_id='beacon.pilot' AND document.path='${context}'`)
        ).trim();
      const documents = async () =>
        (
          await sql(`SELECT string_agg(document.path||'='||version.state||':'||version.content, E'\n' ORDER BY document.path DESC)
            FROM clockgrove.actor_documents AS document JOIN clockgrove.actor_document_versions AS version
              ON (version.tenant_id,version.document_id,version.version)=(document.tenant_id,document.document_id,document.current_version)
            WHERE document.actor_id='beacon.master' AND document.path IN ('${context}','${notes}')`)
        ).trim();
      expect(await holding(sql, SIGN)).toBe("actor_document_versions media_desk_items");
      // A turn whose first attempt recalled the photo and stored its answer and a command, then lost
      // its owner; the next attempt is committing them.
      const taken = await ask("beacon.pilot");
      const second = `run-${randomUUID()}`;
      const [answer, command] = ["reply", "command"].map(
        (role) => `${taken.sessionId}:${role}:${randomUUID()}`,
      ) as [string, string];
      await sql(`ALTER TABLE clockgrove.agent_runs DISABLE TRIGGER USER;
        ALTER TABLE clockgrove.conversation_turn_fibers DISABLE TRIGGER USER;
        INSERT INTO clockgrove.artifact_references SELECT (jsonb_populate_record(kept, jsonb_build_object('artifact_id',made.id))).*
          FROM clockgrove.conversation_turn_fibers AS fiber JOIN clockgrove.artifact_references AS kept
            ON kept.artifact_id=fiber.reply_artifact_id CROSS JOIN unnest(ARRAY['${answer}','${command}']) AS made(id)
          WHERE fiber.run_id='${taken.runId}';
        UPDATE clockgrove.artifact_references SET privacy_class='private_cognition' WHERE artifact_id='${command}';
        UPDATE clockgrove.agent_runs SET status='abandoned', turn=NULL WHERE run_id='${taken.runId}';
        INSERT INTO clockgrove.agent_runs SELECT (jsonb_populate_record(run, jsonb_build_object('run_id','${second}',
            'root_run_id','${second}','status','running','ended_at',NULL,'started_at',clock_timestamp()))).*
          FROM clockgrove.agent_runs AS run WHERE run.run_id='${taken.runId}';
        UPDATE clockgrove.conversation_turn_fibers SET phase='committing', run_id='${second}',
          reply_artifact_id='${answer}', proposal_artifact_id='${command}' WHERE run_id='${taken.runId}';
        ALTER TABLE clockgrove.conversation_turn_fibers ENABLE TRIGGER USER;
        ALTER TABLE clockgrove.agent_runs ENABLE TRIGGER USER`);
      const checkpoints = async () =>
        (
          await sql(`SELECT string_agg(CASE WHEN erased_at IS NULL THEN 'kept' ELSE 'erased' END, ' ')
            FROM clockgrove.artifact_references WHERE artifact_id IN ('${answer}','${command}')`)
        ).trim();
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
      const journal = async (timelineId = owner.scope.timelineId, replayTo = revision) => {
        const answer = await owner.request("/v1/runtime/journal", {
          schemaVersion: 1,
          ...owner.scope,
          timelineId,
          replayTo: replayTo.trim(),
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

      // A turn whose owner was lost still runs when the photo is deleted.
      await sql(
        `ALTER TABLE clockgrove.agent_runs DISABLE TRIGGER USER;
         ALTER TABLE clockgrove.conversation_turn_fibers DISABLE TRIGGER USER;
         UPDATE clockgrove.agent_runs SET status='running', ended_at=NULL, turn=NULL WHERE run_id='${pilot.runId}';
         UPDATE clockgrove.conversation_turn_fibers SET phase='model_running' WHERE run_id='${pilot.runId}';
         ALTER TABLE clockgrove.conversation_turn_fibers ENABLE TRIGGER USER;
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
        command: expect.stringMatching(/^media-withdraw:[0-9a-f-]{36}$/u),
      };
      expect(await withdrawals()).toEqual([first]);
      expect(await keeper.prompt()).toBeNull();
      // The running turn is ended with its prompt, without waiting for anyone to come back.
      expect(await pilot.prompt()).toBeNull();
      expect(
        await sql(`SELECT run.status, fiber.phase FROM clockgrove.agent_runs AS run
          JOIN clockgrove.conversation_turn_fibers AS fiber USING (tenant_id,run_id) WHERE run_id='${pilot.runId}'`),
      ).toMatch(/^cancelled\W+cancelled\s*$/u);
      expect(await promptOf(chatted)).toBeNull();
      expect(
        await sql(
          `SELECT inline_content IS NULL AND erased_at IS NOT NULL FROM clockgrove.artifact_references WHERE artifact_id='${unclaimed}'`,
        ),
      ).toMatch(/^t/u);
      expect(
        await sql(
          `SELECT inline_content IS NULL AND erased_at IS NOT NULL FROM clockgrove.artifact_references WHERE artifact_id='${verdicts}'`,
        ),
      ).toMatch(/^t/u);
      // A prompt prepared before the deletion can't be claimed after it.
      expect(
        await sql(`SELECT set_config('app.tenant_id','${tenantId}',false), set_config('app.principal_id','principal-runtime',false),
            set_config('app.privacy_ceiling','${ceiling}',false);
          SELECT 'outdated '||clockgrove.prompt_outdated('${tenantId}','${worldId}',0,'none')||clockgrove.prompt_outdated('${tenantId}','${worldId}',1,'none')`),
      ).toContain("outdated truefalse");
      expect(await learned()).not.toContain(print);
      // What the marked turns' lines replaced is back, where it fits.
      expect(await documents()).toBe(
        `${context}=active:${lamp}\n${rope}\n${pier}\n${notes}=archived:`,
      );
      expect(await pilotsNotes()).toBe(`${long}|${long}|${longer}`);
      expect(await lists()).toBe(Array(3).fill(`${rope}/${home}`).join("|"));
      // The message whose id only looks like a prompt's is still in its chat.
      expect(await early.said()).toContain("What do you remember of the beacon?");
      expect(await early.prompt()).toEqual(expect.any(String));
      // The turn still committing keeps what its first attempt stored until it is done.
      expect(await checkpoints()).toBe("kept kept");
      // An attempt that takes them over from there writes from the same words, so it is marked too.
      const third = `run-${randomUUID()}`;
      expect(
        await sql(`ALTER TABLE clockgrove.agent_runs DISABLE TRIGGER USER;
          UPDATE clockgrove.agent_runs SET status='abandoned', ended_at=now() WHERE run_id='${second}';
          INSERT INTO clockgrove.agent_runs SELECT (jsonb_populate_record(run, jsonb_build_object('run_id','${third}',
              'root_run_id','${third}','status','running','ended_at',NULL,'started_at',clock_timestamp()))).*
            FROM clockgrove.agent_runs AS run WHERE run.run_id='${second}';
          ALTER TABLE clockgrove.agent_runs ENABLE TRIGGER USER;
          UPDATE clockgrove.conversation_turn_fibers SET run_id='${third}', attempt=attempt+1, lease_epoch=lease_epoch+1 WHERE run_id='${second}';
          SELECT 'marked '||count(*) FROM clockgrove.media_forgotten_runs WHERE run_id='${third}'`),
      ).toContain("marked 1");
      expect(await checkpoints()).toBe("kept kept");
      await sql(
        `UPDATE clockgrove.conversation_turn_fibers SET phase='finalizing' WHERE run_id='${third}'`,
      );
      expect(await checkpoints()).toBe("erased erased");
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
      expect(
        await sql(
          `SELECT 'marked '||count(*) FROM clockgrove.media_forgotten_runs WHERE run_id='${sourced}'`,
        ),
      ).toContain("marked 1");
      const said = (await keeper.said()).split(SIGN).length;
      expect(await promptOf(await goOn("How do you know?"))).not.toContain(SIGN);
      expect((await keeper.said()).split(SIGN).length).toBe(said);
      expect(await promptOf(await goOn())).not.toContain(SIGN);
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

      // A right to repair the world is not its owner's: only the owner, who may merely observe here,
      // deletes what another player brought; the desk knows it as its sender's.
      const member = (who: string, fields: string) =>
        sql(
          `UPDATE clockgrove.world_memberships SET ${fields} WHERE principal_id='principal-${who}'`,
        );
      await member("outsider", "grants=array_append(grants,'runtime:world-repair')");
      expect(await erase({ thing: cassette }, OTHER)).toEqual(missing);
      // A character is never its deleter, as bringer or by the token's claim, and nothing is erased.
      const claiming = await (await fixtureIssuer()).mint("outsider-subject", {
        expiresIn: 3600,
        claims: { role: "owner" },
      });
      await member("outsider", "roles=ARRAY['actor']");
      await member("runtime", "roles=array_append(roles,'actor')");
      expect(await erase({ thing: cassette }, claiming)).toEqual(missing);
      expect(await erase({ item: sound })).toEqual(missing);
      await member("runtime", "roles=array_remove(roles,'actor')");
      expect(await words(sound)).toBe(`kept|${TAPE}`);
      expect(desk.items.has(sound)).toBe(true);
      // The owner by their verified token alone, whose membership is a player's.
      await member("outsider", "grants=ARRAY['runtime:world-observe'], roles=ARRAY['player']");
      expect(await erase({ thing: cassette }, claiming)).toEqual({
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

      // The owner by their membership.
      const owned = await passed("photo", await smallPhoto());
      await submit("bring-owned", "visitor.bring", { item: owned });
      await member("outsider", "roles=ARRAY['owner']");
      expect(await erase({ item: owned }, OTHER)).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(await words(owned)).toBe("erased|-");
      expect((await withdrawals())[2]).toMatchObject({ item: owned, by: "owner" });

      // An owner made a player while the desk is asked completes the deletion they were allowed. One
      // made a player before that, when the desk couldn't confirm, erases nothing.
      const demoted = await passed("photo", await smallPhoto());
      await submit("bring-demoted", "visitor.bring", { item: demoted });
      down = true;
      expect((await erase({ item: demoted }, OTHER)).status).toBe(502);
      down = false;
      await member("outsider", "roles=ARRAY['player']");
      expect(await erase({ item: demoted }, OTHER)).toEqual(missing);
      expect(await words(demoted)).toBe(`kept|${SIGN}`);
      await member("outsider", "roles=ARRAY['owner']");
      meanwhile = async () => {
        meanwhile = async () => {};
        await member("outsider", "roles=ARRAY['player']");
      };
      expect(await erase({ item: demoted }, OTHER)).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(await words(demoted)).toBe("erased|-");
      expect(desk.items.has(demoted)).toBe(false);
      expect((await withdrawals())[3]).toMatchObject({
        item: demoted,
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
      expect(erased).toHaveLength(4);
      expect(await withdrawals()).toHaveLength(5);

      // Brought while the desk is asked to erase it, it still leaves.
      const raced = await passed("photo", await smallPhoto());
      meanwhile = async () => {
        meanwhile = async () => {};
        await submit("bring-raced", "visitor.bring", { item: raced });
      };
      expect(await erase({ item: raced })).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(await withdrawals()).toHaveLength(6);

      // One brought only on a branch is deleted there; the live world never had it.
      const tried = await passed("photo", await smallPhoto());
      const onTrial = { timelineId: trial.branchTimelineId };
      const line = [{ item: tried }, trial.branchTimelineId] as const;
      const brought = await send("bring-tried", "visitor.bring", ...line);
      expect(brought.status, JSON.stringify(brought.body)).toBe(200);
      expect(await shownIn("/v1/runtime/scene", onTrial)).toContain(broughtObjectId(tried));
      expect(
        await owner.request("/v1/runtime/visitors/left", {
          scope: { version: 1, ...owner.scope, ...onTrial },
          target: broughtObjectId(tried),
        }),
      ).toMatchObject({
        status: 200,
        body: { causes: [{ category: "brought", by: { name: "You" } }] },
      });
      expect(await erase({ item: tried, ...onTrial })).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      expect(await shownIn("/v1/runtime/scene", onTrial)).not.toContain(broughtObjectId(tried));
      expect(await words(tried)).toBe("erased|-");

      // One brought only on a branch since archived, which can record no withdrawal: once the desk no
      // longer keeps it, nothing is left to finish and no reading of the branch shows it.
      const filed = await passed("photo", await smallPhoto());
      const late = await send(
        "bring-filed",
        "visitor.bring",
        { item: filed },
        trial.branchTimelineId,
      );
      expect(late.status, JSON.stringify(late.body)).toBe(200);
      await sql(
        `UPDATE clockgrove.timelines SET state='archived' WHERE timeline_id='${trial.branchTimelineId}'`,
      );
      const last = `SELECT max(partition_sequence) FROM clockgrove.events WHERE timeline_id='${trial.branchTimelineId}'`;
      const archived = async () =>
        JSON.stringify((await journal(trial.branchTimelineId, await sql(last))).entities);
      expect(await archived()).toContain(broughtObjectId(filed));
      await sql(`INSERT INTO clockgrove.media_desk_gone (tenant_id,world_id,item_id,principal_id)
        VALUES ('${tenantId}','${worldId}','${filed}','principal-runtime')`);
      await owner.reconcileDispatches();
      expect(await words(filed)).toBe("erased|-");
      expect((await sql("SELECT count(*) FROM clockgrove.media_desk_gone")).trim()).toBe("0");
      expect(await archived()).not.toContain(broughtObjectId(filed));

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
        // The operator's cap decides what a receipt may keep, not what was already let in.
        cap: { level: "off" },
      },
    },
  );
});
