// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: MCP and HTTP page live and copied records in engine order under each place's inspection authority.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { actorDecodeOptions, NO_METRICS, readingOrder } from "@clockgrove/application";
import { decodeEventBytes, decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import type { JournalPage } from "../src/journal-inspector.js";
import { readPlaceMessages } from "../src/place-messages.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { handleWorldMcpRequest } from "../src/world-mcp-server.js";
import { packWith } from "./private-world-undo-fixture.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import { nativeMcpApplication, nativeMcpClient } from "./world-owner/mcp.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("pages both places through MCP and HTTP under each membership", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "world-journal-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const upper = "beacon.upper";
  const town: string[] = [];
  const pack = await packWith(
    path.resolve(import.meta.dirname, "../../../worlds/fixture"),
    directory,
    {
      visitors: (policy) => {
        for (const room of policy.spaces) if (room.id !== upper) town.push(room.id);
      },
      behavior: ({ policy }) => {
        policy.places = [
          { placeId: "town", spaces: town.sort() },
          { placeId: "upper", spaces: [upper] },
        ];
      },
    },
  );
  await runNativeWorldOwnerJourney(pack, async (owner) => {
    const { scope, sql } = owner;
    const app = nativeMcpApplication(owner);
    const mcp = nativeMcpClient(
      "journal-reader",
      async () => "local-reader-session",
      (request) => handleWorldMcpRequest(app, request),
    );
    const local = { schemaVersion: 1, ...scope };
    const merged = { ...local, allPlaces: true, limit: 1 };
    const http = (args: object) => owner.request("/v1/runtime/journal", args);
    const tool = (args: Record<string, unknown>) => mcp.value("world_journal", args);
    try {
      await mcp.connect();
      expect(await tool(merged)).toMatchObject({ ok: false, status: 403 });
      await sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
      );
      expect((await http(merged)).status).toBe(403);
      await sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,'${upper}',principal_id,'upper-member',persona_id,roles,grants,
        '{"version":1,"allowedCategories":["public_scene"]}',now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
      expect(await tool(merged)).toMatchObject({ ok: false, status: 403 });
      await sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}' WHERE space_id='${upper}'`,
      );
      expect((await http({ ...merged, limit: 101 })).status).toBe(400);
      expect((await http({ ...merged, replayTo: "1" })).status).toBe(400);
      for (const spaceId of [upper, scope.spaceId]) {
        const advanced = await owner.submit(
          advanceCommand(owner.world, `advance-${spaceId}`, 120_000n, null),
          { spaceId },
        );
        expect(advanced).toMatchObject({ status: 200 });
      }
      // Keep a visible event in the upper place after the latest one becomes private.
      expect(
        (
          await owner.submit(advanceCommand(owner.world, "advance-upper-again", 240_000n, null), {
            spaceId: upper,
          })
        ).status,
      ).toBe(200);
      const records = [];
      const rows = [];
      for (const [spaceId, placeId] of [
        [scope.spaceId, "town"],
        [upper, "upper"],
      ] as const) {
        const args = { ...local, spaceId };
        const response = await http(args);
        expect(response.status).toBe(200);
        const page = response.body as JournalPage;
        expect(await tool(args)).toMatchObject({ ok: true, value: page });
        expect(page.events.length).toBeGreaterThan(0);
        for (const event of page.events) expect(event).toMatchObject({ spaceId, placeId });
        rows.push(...page.events);
        const bytes: string[] = JSON.parse(
          await sql(`SELECT json_agg(encode(event_bytes,'hex') ORDER BY partition_sequence)
          FROM clockgrove.journal_events WHERE partition_id='${page.events[0]!.partitionId}' AND privacy_class IN ('operator_evidence','public_scene')`),
        );
        const record = bytes.map((hex) => {
          const b = Buffer.from(hex, "hex");
          return decodeEventBytes(b, actorDecodeOptions(b));
        });
        expect(page.events.map((e) => e.eventId)).toEqual(record.map((e) => e.eventId).reverse());
        records.push(record);
      }
      const expected = readingOrder(records);
      let cursor: JournalPage["cursor"];
      for (const [i, event] of expected.entries()) {
        const args = { ...merged, ...(cursor && { cursor }) };
        const response = await http(args);
        expect(response.status).toBe(200);
        const page = response.body as JournalPage;
        expect(await tool(args)).toMatchObject({ ok: true, value: page });
        expect(page.events).toEqual([rows.find((row) => row.eventId === event.eventId)]);
        cursor = page.cursor;
        if (i + 1 < expected.length) expect(cursor).toHaveLength(2);
      }
      expect(cursor).toBeNull();
      const positions = JSON.parse(
        await sql(
          `SELECT json_object_agg(event_id,journal_position::text) FROM clockgrove.journal_events WHERE timeline_id='${scope.timelineId}'`,
        ),
      );
      for (const row of rows) expect(row.journalPosition).toBe(positions[row.eventId]);
      await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author'),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","private_cognition"]}'
        WHERE principal_id='principal-runtime' AND space_id='${scope.spaceId}'`);
      const { branchTimelineId } = await forkFixtureWorld(owner, "journal-places");
      const hidden = rows.find((row) => row.spaceId === upper)!;
      await sql(
        `UPDATE clockgrove.events SET privacy_class='private_cognition' WHERE event_id='${hidden.eventId}'`,
      );
      const visible = (await tool({ ...merged, limit: 100 })).value as JournalPage;
      expect(visible.events.map((row) => row.eventId)).toEqual(
        expected.map((e) => e.eventId).filter((id) => id !== hidden.eventId),
      );
      expect(
        await sql(
          "SELECT string_agg(decision,',' ORDER BY access_id) FROM clockgrove.inspector_accesses WHERE subject='journal' AND principal_id='principal-runtime'",
        ),
      ).toBe(["deny", "deny", "deny", ...Array(5 + 2 * expected.length).fill("allow")].join(","));
      const burst = advanceCommand(owner.world, "journal-burst", 6n * 3_600_000n, null, {
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect((await owner.submit(burst)).status).toBe(200);
      // Neither place has materialized. The live burst lies beyond the cut, and the
      // parent record now hidden by its ceiling stays hidden in the copy too.
      const copy = { ...local, timelineId: branchTimelineId };
      const copyLocal = await http(copy);
      expect(copyLocal.status).toBe(200);
      const inherited = rows.filter(
        (row) => row.privacyClass === "public_scene" && row.eventId !== hidden.eventId,
      );
      expect((copyLocal.body as JournalPage).events).toEqual(
        inherited.filter((row) => row.spaceId === scope.spaceId),
      );
      const both = { ...copy, allPlaces: true };
      const copyMerged = await tool(both);
      expect(copyMerged.ok).toBe(true);
      expect((copyMerged.value as JournalPage).events).toEqual(
        expected.flatMap((event) => inherited.filter((row) => row.eventId === event.eventId)),
      );
      expect(new Set((copyMerged.value as JournalPage).events.map((row) => row.placeId))).toEqual(
        new Set(["town", "upper"]),
      );
      // The other place receives the weather while its own clock is still behind. The cause
      // lies beyond the first 100 positions, so sorting only the two visible windows is wrong.
      const rain = await owner.submit({
        ...advanceCommand(owner.world, "late-rain", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 7000 },
      });
      expect(rain).toMatchObject({ status: 200 });
      await withClient(
        owner.fixture.environment,
        async (client) => {
          const {
            messages: [delivery],
          } = await readPlaceMessages(
            client,
            decodeOpaqueId(scope.tenantId, "TenantId"),
            "late-rain:dispatch:world-reactions",
          );
          const answer = await new PostgreSqlCommandOwner(client, NO_METRICS).answerPlace(
            delivery!.scope,
            delivery!.message,
            () => BigInt(Date.now()),
          );
          expect(answer.outcome).toBe("committed");
        },
        owner.fixture.database,
      );
      const cause = await sql(
        "SELECT event_id FROM clockgrove.events WHERE command_id='late-rain' AND event_type='weather.changed'",
      );
      const effect = await sql(
        `SELECT event_id FROM clockgrove.events WHERE causation_id='${cause}' AND space_id='${upper}' AND event_type='weather.changed'`,
      );
      expect(effect).not.toBe("");
      const full = { ...local, allPlaces: true };
      const first = (await tool(full)).value as JournalPage;
      expect(first.events).toHaveLength(100);
      expect(first.events.map((e) => e.eventId)).not.toContain(effect);
      expect(first.cursor).toHaveLength(2);
      const next = { ...full, cursor: first.cursor };
      const all = [...first.events];
      for (let page = first; page.cursor; ) {
        const response = await http({ ...full, cursor: page.cursor });
        expect(response.status).toBe(200);
        page = response.body as JournalPage;
        expect(page.events.length).toBeGreaterThan(0);
        expect(page.events.length).toBeLessThanOrEqual(100);
        all.push(...page.events);
        expect(all.length).toBeLessThanOrEqual(Number(first.journalHead));
      }
      expect(
        all.filter((e) => e.eventId === cause || e.eventId === effect).map((e) => e.eventId),
      ).toEqual([cause, effect]);
      const townIds = all.filter((e) => e.spaceId === scope.spaceId).map((e) => e.eventId);
      expect(townIds.length).toBeGreaterThan(100);
      expect(townIds).toEqual(
        JSON.parse(
          await sql(`SELECT json_agg(event_id ORDER BY partition_sequence)
        FROM clockgrove.journal_events WHERE space_id='${scope.spaceId}' AND privacy_class IN ('operator_evidence','public_scene')`),
        ),
      );
      await sql(
        `UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE space_id='${upper}'`,
      );
      expect((await http(both)).status).toBe(403);
      expect(await tool(next)).toMatchObject({ ok: false, status: 403 });
      await sql(
        `INSERT INTO clockgrove.inspector_accesses (tenant_id,principal_id,world_id,timeline_id,space_id,command_id,decision,reason_code) SELECT '${scope.tenantId}','principal-runtime','w','t','s','filler','deny','authority-mismatch' FROM generate_series(1,300)`,
      );
      expect((await http(merged)).status).toBe(429);
      expect(await tool(merged)).toMatchObject({ ok: false, status: 429 });
    } finally {
      await mcp.client.close();
    }
  });
});
