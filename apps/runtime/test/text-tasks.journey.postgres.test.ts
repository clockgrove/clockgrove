import { expect, it, onTestFinished, vi } from "vitest";
import {
  decodeBrowserScope,
  decodeOpaqueId,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { runTextClient } from "../../../packages/client/text/text-client.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { literal } from "../local/hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { FIXTURE_PACK } from "../local/world-pack.js";

it("reads Tasks against dev:world with author-only scoped state and lossless run identifiers", async () => {
  let fixture: { tools: { psql: string }; environment: Record<string, string> } | undefined;
  // Capture the real disposable fixture for seeding; PostgreSQL, workerd and HTTP remain real.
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
    const sql = (text: string) => database.psqlQuery(fixture!.tools, fixture!.environment, text);
    const run = 'text-tasks-run "pond"\\revision';
    const snapshot = {
      applicationRunId: run,
      state: "clarification_wait",
      revision: "2",
      enteredAt: "100",
      waitExpiresAt: "604800100",
      evidence: { changesetHash: "sha256:tasks-pond", reasonCode: "needs-water-source" },
    };
    await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author') WHERE principal_id='principal-runtime';
      INSERT INTO clockgrove.worlds(tenant_id,world_id,lifecycle_status) VALUES (${literal(scope.tenantId)},'tasks-other-world','ready');
      INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id) VALUES (${literal(scope.tenantId)},'tasks-other-world','tasks-other-timeline');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,'tasks-other-world','tasks-other-timeline',space_id,principal_id,'tasks-other-membership','tasks-other-persona',roles,grants,privacy_ceiling,committed_at FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
      INSERT INTO clockgrove.authoring_workflows(tenant_id,world_id,timeline_id,run_id,request,snapshot)
      VALUES (${literal(scope.tenantId)},${literal(scope.worldId)},${literal(scope.timelineId)},${literal(run)},'{"compilerPrivate":"do-not-display"}',${literal(JSON.stringify(snapshot))}::jsonb);`);
    const printed: string[] = [];
    let credential = owner.credential;
    const input = async function* () {
      yield `tasks ${JSON.stringify(run)}`;
      credential = player.credential;
      yield `tasks ${JSON.stringify(run)}`;
      credential = "invalid-credential";
      yield `tasks ${JSON.stringify(run)}`;
      credential = owner.credential;
      for (const command of [
        "tasks",
        "tasks extra extra",
        'tasks "unfinished',
        'tasks " outer "',
        'tasks ""',
      ])
        yield command;
      yield "tasks missing-run";
      yield `tasks ${JSON.stringify(run)}`;
      yield "help";
      yield "quit";
    };
    const client = await runTextClient({
      origin,
      scope,
      credential: async () => credential,
      input: input(),
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const tasks = printed.filter((text) => text.startsWith("Tasks: "));
    expect(tasks).toHaveLength(2);
    expect(JSON.parse(tasks[0]!.slice("Tasks: ".length))).toEqual({
      version: 1,
      ...scope,
      snapshot,
    });
    expect(tasks[1]).toBe(tasks[0]);
    expect(
      printed.filter((text) => text === "tasks refused: authorization_refused\n"),
    ).toHaveLength(2);
    expect(printed).toContain("tasks refused: malformed-token\n");
    expect(printed.filter((text) => text === "usage: tasks <applicationRunId>\n")).toHaveLength(5);
    expect(printed.at(-1)).toContain("tasks <applicationRunId>");
    expect(printed.join("")).not.toContain("compilerPrivate");
    expect(printed.join("")).not.toContain(owner.credential);
    const world = new WorldClient(origin);
    const request = {
      version: 1 as const,
      ...scope,
      applicationRunId: decodeOpaqueId(run, "RunId"),
    };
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
  } finally {
    await cleanup();
  }
});
