// test-tier: 1
// test-seconds: 15
// test-claim: A player's read, invitation or pass renews a kept world. Oversight and deleting media let it expire.
// test-reason: Uses the local Worker, the guest issuer, a media withdrawal and the PostgreSQL expiry sweep together.
import { expect, it } from "vitest";
import { guestScope } from "./guest-shared-world.js";
import { lighthouseWorld } from "./lighthouse-world.js";

it("renews a kept world only for its players’ activity", async () => {
  await lighthouseWorld("A boat.", async ({ live, tool, post, sql }) => {
    const { token } = await tool("play_start", {});
    const scope = await guestScope(live.origin, token);
    const where = `WHERE world_id='${scope.worldId}'`;
    const age = () =>
      sql(`BEGIN;
      SET LOCAL session_replication_role = replica;
      UPDATE clockgrove.authority_decisions SET decided_at='2000-01-01' ${where};
      UPDATE clockgrove_birth.kept_worlds SET played_at='2000-01-01' ${where};
      COMMIT`);
    const activity = () => sql(`SELECT count(*) FROM clockgrove_birth.kept_worlds ${where} AND played_at > '2000-01-01'`);
    const sweep = () => sql("SELECT clockgrove.expire_idle_worlds(20)");
    const settings = (who: string) => post("/v1/runtime/settings", { version: 1, ...scope }, who);
    await age();
    expect((await settings(token)).status).toBe(200);
    expect(await activity()).toBe("1");
    expect(await sweep()).toBe("0");
    await age();
    expect((await tool("play_look", { token })).look).toBeDefined();
    expect(await activity()).toBe("1");
    expect(await sweep()).toBe("0");
    await age();
    expect((await tool("play_invite", { token })).invitation).toBeTypeOf("string");
    expect(await activity()).toBe("1");
    expect(await sweep()).toBe("0");
    await age();
    expect((await tool("make_pass", { token })).pass).toBeTypeOf("string");
    expect(await activity()).toBe("1");
    expect(await sweep()).toBe("0");

    const { notice } = await tool("play_media", { token });
    const { upload } = await tool("play_media_send", {
      token,
      kind: "photo",
      upload: btoa("boat"),
      agree: notice.version,
    });
    const { thingId } = (await tool("shared_bring", { token, item: upload.item })).outcome;
    expect(thingId).toBeTypeOf("string");
    await age();
    expect(await activity()).toBe("0");
    expect((await settings(live.owner.credential)).status).toBe(200);
    expect(await activity()).toBe("0");
    expect((await tool("play_media_delete", { token, thingId })).thing).toBe("withdrawn");
    expect(await activity()).toBe("0");
    expect(await sql(`SELECT coalesce(string_agg(d.action_id, ','), '') FROM clockgrove.authority_decisions d ${where}
      AND d.outcome='allow' AND d.decided_at > '2000-01-01' AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || d.world_id
      AND NOT EXISTS (SELECT FROM clockgrove.journal_events e WHERE e.command_id=d.command_id AND e.event_type='visitor.withdrawn')`)).toBe("");
    expect(await sweep()).toBe("1");
    expect(await sql(`SELECT count(*) FROM clockgrove.worlds ${where}`)).toBe("0");
  });
});
