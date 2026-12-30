// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: A witnessed encounter keeps a bounded private choice, made from the resident's own memories without player names, and replays its effect once.

import {
  inspectCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodePrivacyCeiling } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { ScriptedDecider } from "@clockgrove/model-gateway";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { RUBRIC_PILOT_MODEL } from "../src/actor-model.js";
import { utilityDriver } from "../src/decision-shadow.js";
import { enableLocalModelLog } from "../src/local-model-log.js";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { busyResident } from "./busy-resident.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, settledReactions, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("keeps a resident's reason private and replays the escape without inference", async ({
  onTestFinished,
}) => {
  enableLocalModelLog();
  const logs = vi.spyOn(console, "info");
  onTestFinished(() => logs.mockRestore());
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const action = { kind: "encounter", label: "Corner the keeper" };
    const point = {
      actorId: "beacon.master",
      spaceId: "beacon.hall",
      choices: [
        { id: "escape", label: "Run away", effect: { kind: "go", exit: "north" } },
        { id: "bluff", label: "Bluff", effect: { kind: "say", line: "Help is coming." } },
        { id: "hide", label: "Stay quiet", effect: { kind: "quiet" } },
      ],
      fallback: "bluff",
    };
    const routeModel = RUBRIC_PILOT_MODEL.aliases[0]!.routes[0]!.model;
    const script = new ScriptedDecider({
      ["vercel-ai-gateway/" + routeModel]: ["unlisted", "response_0"].map((label) => ({
        kind: "answer",
        answer: { type: "choice", label, confidence: 1 },
        answers: { motive: { type: "choice", label: "safety", confidence: 1 } },
        costUsd: 0,
      })),
    });
    const driver = utilityDriver(
      { WORLD_MODEL_CONFIG: JSON.stringify(RUBRIC_PILOT_MODEL) },
      (operation) => withClient(fixture.environment, operation),
      script,
    )!;
    const { calls } = script;
    let choose: ReturnType<NonNullable<typeof driver.character>>;
    const { submit, identity, target, route, authorization, sql } = await visitorFixture(
      fixture,
      "planted",
      undefined,
      true,
      async (source) => {
        for (const [key, fields] of Object.entries({
          clock: { time: "play" },
          visitors: {
            livingOnly: true,
            residentDecisions: [
              { ...point, id: "welcome", when: { kind: "enter" } },
              {
                ...point,
                id: "corner",
                when: { kind: "act", label: action.label },
                model: { alias: RUBRIC_PILOT_MODEL.alias, maxCostMicrousd: 1000 },
                fallback: "hide",
              },
            ],
          },
        })) {
          const path = "policies/" + key + ".json";
          await putResource(source, "policies", path, {
            ...(decodeResource(source.resources[path]!, path) as object),
            ...fields,
          });
        }
      },
      (...args) => choose(...args),
    );
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    choose = driver.character!(scope, async () => ({ admitted: true }));
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "look",
      requestId: "look",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const acts = () =>
      withClient(fixture.environment, async (client) =>
        (await new PostgreSqlCommandOwner(client).visitorWorld(scope, context)).acts.filter(
          (a) => a.kind === "encounter",
        ),
      );
    const read = (cursor: string) =>
      withClient(fixture.environment, (client) =>
        readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          context,
          {
            principalId: identity.principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: {
              ...scope,
              privacyClass: "public_scene",
              interest: { selection: null, conversation: false, operator: false },
            },
          },
          { describe: false, cues: [], cursor },
        ),
      );
    const corner = (key: string) => submit(key, { action }, null, identity, "visitor.commons");
    const operator = {
      ...authorization,
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["public_scene", "operator_evidence"],
      }),
    };
    const inspect = (result: Awaited<ReturnType<typeof submit>>) =>
      withClient(fixture.environment, async (client) => {
        const view = await inspectCommand(operator, result.events[0]!.commandId, {
          transactions: new PostgreSqlPersistenceTransactionPort(client),
          events: (reader) =>
            new JournalRangeReader(
              new PostgreSqlJournalRangeSource(client, reader),
              JOURNAL_EVENT_REGISTRY,
            ),
        });
        return view.events.find((event) => event.type === "visitor.decision")?.payload;
      });
    expect(await acts()).toEqual([]);
    const before = (await read("")).cursor ?? "";
    const joined = await submit("join");
    expect(await inspect(joined)).toMatchObject({
      point: "welcome",
      choice: "bluff",
      reason: "No model requested",
      modelStatus: "off",
    });
    expect(
      JSON.stringify((await read(before)).frames, (_, v) =>
        typeof v === "bigint" ? String(v) : v,
      ),
    ).toContain("Help is coming.");
    expect(calls).toHaveLength(0);
    expect(await acts()).toEqual([action]);
    choose = driver.character!(scope, async () => ({
      admitted: false,
      cause: "usage_budget_exhausted",
    }));
    expect(await inspect(await corner("spent"))).toMatchObject({
      choice: "hide",
      modelStatus: "budget",
    });
    choose = driver.character!(scope, async () => {
      throw new Error("admission failed");
    });
    expect(await inspect(await corner("failed"))).toMatchObject({
      choice: "hide",
      modelStatus: "unavailable",
    });
    expect(calls).toHaveLength(0);
    choose = driver.character!(scope, async () => ({ admitted: true }));
    expect(await inspect(await corner("bad"))).toMatchObject({
      choice: "hide",
      reason: "No usable model answer",
      modelStatus: "invalid",
    });
    const cursor = (await read("")).cursor ?? "";
    await submit("named", { text: `I am ${identity.personaId}.` }, null, identity, "visitor.say");
    // More recent anonymous arrivals here and elsewhere must follow
    // recognized speech. The more recent of those two is in another room.
    await sql(busyResident("arrivals"));
    const fled = await corner("escape");
    expect(await inspect(fled)).toMatchObject({
      actorId: "beacon.master",
      point: "corner",
      choice: "escape",
      reason: "Avoid danger",
      modelStatus: "picked",
    });
    expect(fled.events.map((event) => event.type)).toEqual(["VisitorSpeech"]);
    expect(await acts()).toEqual([]);
    expect((await corner("again")).outcome).toBe("rejected");
    expect((await corner("escape")).events).toEqual(fled.events);
    const feed = JSON.stringify((await read(cursor)).frames, (_, v) =>
      typeof v === "bigint" ? String(v) : v,
    );
    expect(feed).toContain("Keeper");
    expect(feed).not.toContain("Avoid danger");
    expect(feed).not.toContain("visitor.decision");
    expect(
      await sql("SELECT count(*) FROM clockgrove.events WHERE event_type='character.left'"),
    ).toBe("1");
    const asked = JSON.parse(calls[1]!.state);
    expect(asked.visitor).toBe(action.label);
    expect(asked.memory).toMatchObject([
      { words: action.label },
      { event: "VisitorSpeech", words: "I am visitor 1." },
      ...["bad", "failed", "spent"].map(() => ({ words: action.label })),
      { event: "VisitorTransition", spaceId: "beacon.hall", passage: { direction: "arrival" } },
      { event: "VisitorTransition", spaceId: "beacon.hall", passage: { direction: "arrival" } },
      { event: "VisitorTransition", spaceId: "beacon.gallery", passage: { direction: "arrival" } },
    ]);
    expect(calls[1]?.state).not.toContain(identity.personaId);
    expect(calls[1]?.question).toMatchObject({
      options: { response_0: "Run away", response_1: "Bluff", response_2: "Stay quiet" },
    });
    await withClient(fixture.environment, async (client) => {
      expect(await settledReactions(sql, client)).toContain("escape consumed");
      const replay = await verifyPartitionReplay(operator, { ...target, ...route }, "exact", {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, operator),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      });
      expect(replay.mismatches).toEqual([]);
    });
    expect(calls).toHaveLength(2);
    const lines = logs.mock.calls
      .filter(([line]) => String(line).includes('"model-call"'))
      .map(([line]) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toEqual({
      event: "model-call",
      feature: "utility",
      outcome: "completed",
      costMicrousd: 0,
      callIdSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
  });
});
