// test-tier: 0
// test-seconds: 5
// test-claim: An act that a guest in earshot hears, and whose hearing ends their wait, has its
//   reaction message consumed from the real Queue, with none refused and nothing said of the hearing.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { visitorSource } from "./visitor-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("consumes the message of an act that changes a standing sound a guest hears", async () => {
  if (!isNativeWorldOwnerChild()) {
    const pack = await mkdtemp(join(tmpdir(), "reaction-hearing-"));
    try {
      const { manifest, resources } = await visitorSource("dark");
      await writeFile(join(pack, "manifest.json"), encodeResource(manifest));
      for (const [path, bytes] of Object.entries(resources)) {
        const file = join(pack, "resources", path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, bytes);
      }
      const file = "apps/runtime/test/reaction-hearing.journey.postgres.test.ts";
      await runNativeWorldOwnerProcess(file, pack, { queues: true });
    } finally {
      await rm(pack, { recursive: true, force: true });
    }
    return;
  }
  await withNativeWorldOwner(async ({ sql, submit, request, logs, world }) => {
    const guest = "outsider-session-token";
    await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
      SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
    const act = async (key: string, type: string, fields: object, credential?: string) => {
      const revision = type === "containment.put" ? 0n : null;
      const payload = { schemaVersion: 1, ...fields };
      const command = { ...advanceCommand(world, key, 0n, revision), type, payload };
      const result = await submit(command, {}, credential);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    };
    const lamp = "beacon.hammer";
    await act("join", "visitor.join", {});
    await act("guest-join", "visitor.join", {}, guest);
    await act("ignite", "visitor.sense", { action: { kind: "light", target: lamp } });
    const wait = { instruction: { kind: "wait", perception: "sound" } };
    await act("wait", "visitor.stand", wait, guest);
    await act("cover", "containment.put", { objectId: lamp, containerId: "beacon.chest" });
    expect(
      JSON.parse(
        await sql(`SELECT json_agg(json_build_array(event_type,privacy_class,coalesce(payload->>'personaId',principal_id))
          ORDER BY partition_sequence) FROM clockgrove.events WHERE command_id='cover'`),
      ),
    ).toEqual([
      ["containment.put", "public_scene", "principal-runtime"],
      ["visitor.hearing", "operator_evidence", "persona-outsider"],
      ["visitor.hearing", "operator_evidence", "persona-runtime"],
      ["visitor.standing", "public_scene", "principal-outsider"],
    ]);
    const settled = "consumed_at IS NOT NULL OR dead_lettered_at IS NOT NULL";
    await waitForOwnerSql(
      sql,
      `SELECT count(*) FROM clockgrove.event_dispatches WHERE dispatch_id='cover:dispatch:world-reactions' AND (${settled})`,
      "1",
    );
    // The message names the act's first event and its two public ones, and nothing of the hearings.
    expect(
      JSON.parse(
        await sql(`SELECT json_agg(json_build_array(dispatch_id,payload,consumed_at IS NOT NULL,dead_letter_class))
          FROM clockgrove.event_dispatches`),
      ),
    ).toEqual([
      ["cover:dispatch:world-reactions", { eventId: "cover:event:0", eventCount: 2 }, true, null],
    ]);
    expect((await request("/dispatches/dlq", {})).body).toEqual([]);
    expect(logs().filter((log) => log.includes("inconsistent"))).toEqual([]);
  });
});
