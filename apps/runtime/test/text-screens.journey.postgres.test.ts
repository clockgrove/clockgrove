// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.5
// test-claim: One text-client session reads every Wave 8 screen through real dev:world and decodes
//   its facts through the public client SDK; Tasks refuses players and foreign scopes and never
//   shows the private request.
import { expect, it, onTestFinished, vi } from "vitest";
import {
  decodeAuthoringWorkflowView,
  decodeBrowserScope,
  decodeEcologyObservation,
  decodeOpaqueId,
  decodeResidentHistory,
  decodeSettingsView,
  decodeWorldAwaySummary,
  decodeWorldDirectory,
  decodeWorldStatus,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { runTextClient } from "../../../packages/client/text/text-client.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { literal } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { FIXTURE_PACK } from "../local/world-pack.js";

database.needsOwnDatabaseServer("summary visibility depends on the cluster-wide snapshot xmin");

it("reads every Wave 8 screen against dev:world through the public SDK decoders, and Tasks only as the author of its scope", async () => {
  let fixture: { tools: { psql: string }; environment: Record<string, string> } | undefined;
  const original = database.withDisposableDatabase;
  const capture = vi
    .spyOn(database, "withDisposableDatabase")
    .mockImplementation((operation: (value: unknown) => Promise<unknown>, options: unknown) =>
      original(async (value: typeof fixture) => {
        fixture = value;
        return operation(value);
      }, options),
    );
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let ready!: (value: LocalWorldReady) => void;
  const readiness = new Promise<LocalWorldReady>((resolve) => {
    ready = resolve;
  });
  const running = runLocalWorld({ pack: FIXTURE_PACK, port: 0, sessionMs: 60_000 }, ready, stopped);
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      stop();
      try {
        await running;
      } finally {
        capture.mockRestore();
      }
    })());
  onTestFinished(cleanup);
  try {
    const {
      origin,
      scope: rawScope,
      owner,
      player,
    } = await Promise.race([
      readiness,
      running.then(() => {
        throw new Error("dev:world exited before ready");
      }),
    ]);
    const scope = decodeBrowserScope(rawScope);
    const snapshot = {
      applicationRunId: "text-parity-run",
      state: "clarification_wait",
      revision: "2",
      enteredAt: "100",
      waitExpiresAt: "604800100",
      evidence: { changesetHash: "sha256:tasks-pond", reasonCode: "needs-water-source" },
    };
    await database.psqlQuery(
      fixture!.tools,
      fixture!.environment,
      `
      UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author')
      WHERE principal_id='principal-runtime';
      INSERT INTO clockgrove.worlds(tenant_id,world_id,lifecycle_status) VALUES (${literal(scope.tenantId)},'tasks-other-world','ready');
      INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id) VALUES (${literal(scope.tenantId)},'tasks-other-world','tasks-other-timeline');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,'tasks-other-world','tasks-other-timeline',space_id,principal_id,'tasks-other-membership','tasks-other-persona',roles,grants,privacy_ceiling,committed_at FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
      INSERT INTO clockgrove.authoring_workflows(tenant_id,world_id,timeline_id,run_id,request,snapshot)
      VALUES (${literal(scope.tenantId)},${literal(scope.worldId)},${literal(scope.timelineId)},
      'text-parity-run','{"compilerPrivate":"do-not-display"}',${literal(JSON.stringify(snapshot))}::jsonb);`,
    );
    const sql = (query: string) => database.psqlQuery(fixture!.tools, fixture!.environment, query);
    const scopeWhere = `tenant_id=${literal(scope.tenantId)}
      AND world_id=${literal(scope.worldId)} AND timeline_id=${literal(scope.timelineId)}`;
    const expectedReadThrough = (
      await sql(`SELECT event_id FROM clockgrove.events WHERE ${scopeWhere}
        AND privacy_class='public_scene' ORDER BY transaction_id DESC,journal_position DESC LIMIT 1`)
    ).trim();
    const cursorQuery = `SELECT coalesce(jsonb_agg(to_jsonb(cursor)), '[]'::jsonb)::text
      FROM clockgrove.member_feed_cursors cursor
      WHERE ${scopeWhere} AND principal_id='principal-player'`;
    const initialCursor = await sql(cursorQuery);
    expect(initialCursor.trim()).toBe("[]");
    const printed: string[] = [];
    let credential = player.credential;
    const client = await runTextClient({
      origin,
      scope,
      credential: async () => credential,
      input: (async function* () {
        yield "home";
        yield "residents fixture.keeper";
        yield "ecology";
        yield "journal";
        credential = owner.credential;
        yield "tasks text-parity-run";
        credential = player.credential;
        yield "tasks text-parity-run";
        yield "settings";
        yield "quit";
      })(),
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const rows = printed
      .flatMap((text) => text.trimEnd().split("\n"))
      .filter((line) => /^(Home|Residents|Ecology|Journal|Tasks|Settings)/u.test(line));
    const labels = [
      "Home directory",
      "Home status",
      "Residents",
      "Ecology",
      "Journal feed",
      "Journal summary",
      "Tasks",
      "Settings",
    ];
    expect(rows.map((line) => line.slice(0, line.indexOf(": ")))).toEqual(labels);
    const read = (label: string) =>
      JSON.parse(rows.find((line) => line.startsWith(`${label}: `))!.slice(label.length + 2));
    const directory = decodeWorldDirectory(read("Home directory"));
    expect(directory.entries).toEqual(
      ["fixture.neighborhood", "fixture.zz-household-store"].map((spaceId) => ({
        ...scope,
        spaceId,
        worldLabel: scope.worldId,
        spaceLabel: spaceId,
      })),
    );
    const status = decodeWorldStatus(read("Home status"));
    expect(status.feed).toEqual([]);
    expect(status.clock).toEqual({
      simulationTime: "8640000000",
      runState: "paused",
      speed: 1,
      dayLengthMs: "86400000",
      day: "101",
      timeOfDayMs: "0",
    });
    expect(decodeResidentHistory(read("Residents"))).toEqual({
      version: 1,
      ...scope,
      actorId: "fixture.keeper",
      revision: "0",
      simulationTime: "8640000000",
      status: "alive",
      lifecycle: "withheld",
      parentIds: [],
      household: {
        householdId: "fixture.household",
        memberIds: ["fixture.companion", "fixture.dependent", "fixture.keeper"],
      },
      events: [],
      beforeSequence: null,
      archives: [],
    });
    const ecology = decodeEcologyObservation(read("Ecology"));
    expect(ecology.weather).toEqual({ rainIntensity: 0 });
    expect(ecology.resources).toEqual(
      ["fixture.den-stash", "fixture.pantry-bin", "fixture.snack-dish", "fixture.trash-can"]
        .map((objectId) => ({ objectId, kind: "food", quantity: 0 }))
        .concat([{ objectId: "fixture.water-bowl", kind: "water", quantity: 0 }]),
    );
    expect(ecology.vegetation.map((plant) => plant.objectId)).toEqual([
      "fixture.cedar",
      "fixture.herb",
    ]);
    expect(ecology.envelope).toEqual({ status: "not_configured" });
    expect(read("Journal feed")).toEqual([]);
    const summary = decodeWorldAwaySummary(read("Journal summary"));
    expect(summary.items).toEqual([]);
    expect(summary.readThroughEventId).toBe(expectedReadThrough);
    expect(await sql(cursorQuery)).toBe(initialCursor);
    expect(summary.nextAfterEventId).toBeUndefined();
    expect(summary.method).toBe("deterministic-grouping");
    expect(decodeAuthoringWorkflowView(read("Tasks"))).toEqual({
      version: 1,
      ...scope,
      snapshot: { ...snapshot, revision: 2n, enteredAt: 100n, waitExpiresAt: 604800100n },
    });
    expect(
      printed.filter((text) => text === "tasks refused: authorization_refused\n"),
    ).toHaveLength(1);
    expect(printed.join("")).not.toContain("compilerPrivate");
    const world = new WorldClient(origin);
    const request = {
      version: 1 as const,
      ...scope,
      applicationRunId: decodeOpaqueId("text-parity-run", "RunId"),
    };
    // The first is another world the owner is an author in; the run does not belong to it.
    for (const foreign of [
      {
        worldId: decodeOpaqueId("tasks-other-world", "WorldId"),
        timelineId: decodeOpaqueId("tasks-other-timeline", "TimelineId"),
      },
      { tenantId: decodeOpaqueId("other-tenant", "TenantId") },
      { worldId: decodeOpaqueId("other-world", "WorldId") },
      { timelineId: decodeOpaqueId("other-timeline", "TimelineId") },
    ]) {
      await expect(
        world.readAuthoringWorkflow(
          async () => owner.credential,
          { ...request, ...foreign },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(decodeSettingsView(read("Settings"))).toEqual({
      version: 1,
      ...scope,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene", "conversation"] },
      safety: { rules: [], freeText: { status: "allowed" } },
      media: {
        picture: { allowed: false, reason: "world_disallows" },
        ambient_sound: { allowed: false, reason: "world_disallows" },
        voice: { allowed: false, reason: "world_disallows" },
        comic_strip: { allowed: false, reason: "world_disallows" },
        gazette: { allowed: false, reason: "world_disallows" },
        video: { allowed: false, reason: "world_disallows" },
      },
    });
    expect(printed.join("")).not.toContain(player.credential);
    expect(printed.join("")).not.toContain(owner.credential);
  } finally {
    await cleanup();
  }
});
