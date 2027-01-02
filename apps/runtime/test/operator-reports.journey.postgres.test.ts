// test-tier: 1
// test-seconds: 13
// test-claim: A deployment operator can receive an alert, read a private guest report, mute the speaker and undo the mute without a trusted issuer.
// test-reason: Guest MCP admission, witnessed speech and the operator's PostgreSQL session share a real private game.
import { expect, it, vi } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";
import { playCollector } from "./play-collector.js";

it("keeps private guest reports reviewable without a trusted issuer", async ({
  onTestFinished,
}) => {
  const collector = await playCollector();
  vi.stubEnv("TELEMETRY_OTLP_ENDPOINT", collector.endpoint);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    collector.close();
  });
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("private", true, undefined, {
    noTestIssuer: true,
    policy: { sharedGuests: false, privateGuests: true, livingOnly: true },
  });
  if (!fixture) throw new Error("Missing guest database");
  const sql = (query: string) => adminSql(fixture.environment, query);
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const { error, text, value } = await call(name, args);
    expect(error, text).toBe(false);
    return value;
  };
  const host = await ok("play_start");
  const { invitation } = await ok("play_invite", { token: host.token });
  const friend = await ok("play_join", { invitation });
  const say = async (text: string) =>
    (await ok("say", { token: friend.token, text })).outcome.status;
  expect(await say("Leave the lighthouse.")).toBe("committed");
  const heard = await ok("wait", { token: host.token });
  const eventId = heard.items.at(-1).eventIds[0];
  const report = {
    token: host.token,
    personId: friend.personaId,
    eventId,
    requestId: "lighthouse",
    note: "I was asked to leave.",
  };
  await sql("ALTER FUNCTION clockgrove.operator_reports(text,bigint,boolean) RENAME TO offline");
  try {
    expect((await call("play_report", report)).error).toBe(true);
    expect(await sql("SELECT count(*) FROM clockgrove.visitor_reviews")).toBe("0");
  } finally {
    await sql("ALTER FUNCTION clockgrove.offline(text,bigint,boolean) RENAME TO operator_reports");
  }
  for (const _attempt of ["first", "retry"])
    expect(await ok("play_report", report)).toMatchObject({ received: true });

  const operator = (query: string) => sql(`SET ROLE clockgrove_migrator; ${query}`);
  const rows = await operator("SELECT * FROM clockgrove.operator_reports('Alice',0,false)");
  const entry = JSON.parse(rows.replace(/^SET\n/u, ""));
  const { tenantId, worldId } = host.world;
  expect(entry).toMatchObject({
    tenantId,
    worldId,
    id: "1",
    note: "I was asked to leave.",
    text: "Leave the lighthouse.",
    evidence: { personId: friend.personaId, placeId: "beacon.hall", moment: { eventId } },
  });
  const target = `'Alice','${tenantId}','${worldId}',${entry.id}`;
  await operator(`SELECT clockgrove.operator_decide(${target},'mute',null)`);
  expect(await say("Still here.")).toBe("refused");
  await operator(`SELECT clockgrove.operator_undo(${target})`);
  expect(await say("Welcome back.")).toBe("committed");

  const alerts = () =>
    collector.metricBodies.filter((body) => body.includes("clockgrove.visitor.reports.event"));
  await expect.poll(alerts).toHaveLength(1);
  const [body] = alerts();
  expect(body).not.toContain(friend.personaId);
  expect(body).not.toContain(host.personaId);
  expect(body).not.toContain(report.note);
  expect(body).not.toContain("Leave the lighthouse.");
  const metrics = JSON.parse(body!).resourceMetrics[0].scopeMetrics[0].metrics;
  expect(
    metrics.find((metric: { name: string }) => metric.name === "clockgrove.visitor.reports.event")
      .gauge.dataPoints,
  ).toEqual([
    {
      attributes: [{ key: "clockgrove.world.id", value: { stringValue: worldId } }],
      timeUnixNano: expect.any(String),
      asInt: "1",
    },
  ]);

  const actor = `operator:${await sql("SELECT session_user")}:Alice`;
  expect(await sql("SELECT reader FROM clockgrove.visitor_report_reads")).toBe(actor);
  expect(await sql("SELECT moderator FROM clockgrove.visitor_moderator_actions")).toBe(actor);
  expect(
    await sql("SELECT reopened_by FROM clockgrove.visitor_reviews WHERE reopens IS NOT NULL"),
  ).toBe(actor);

  await operator("SELECT * FROM clockgrove.operator_reports('Bob',1,true)");
  expect(
    await sql("SELECT review_id FROM clockgrove.visitor_report_reads WHERE reader LIKE '%:Bob'"),
  ).toBe(await sql("SELECT review_id FROM clockgrove.visitor_reviews WHERE reopens IS NOT NULL"));
  await sql(`UPDATE clockgrove_birth.kept_worlds SET surrendered=true WHERE world_id='${worldId}'`);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(1)")).toBe("1");
  expect(await sql("SELECT count(*) FROM clockgrove.visitor_report_reads")).toBe("0");
});
