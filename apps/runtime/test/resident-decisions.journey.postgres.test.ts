// test-tier: 0
// test-seconds: 2
// test-claim: A witnessed encounter keeps a bounded private choice and replays its effect once.

import {
  inspectCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodePrivacyCeiling } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("keeps a resident's reason private and replays the escape without inference", async () => {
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
    const calls: unknown[] = [];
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
                model: { alias: "resident", maxCostMicrousd: 500 },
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
      (actor, command, alias, max) => ({
        async pick(request) {
          calls.push({ actor, command, alias, max, request });
          return {
            status: "completed",
            label: calls.length === 1 ? "unlisted" : "response_0",
            choices: { motive: "safety" },
            model: "script",
            costMicrousd: 0,
            confidence: 1,
            latencyMs: 1,
          };
        },
      }),
    );
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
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
    const inspect = (result: Awaited<ReturnType<typeof submit>>) =>
      withClient(fixture.environment, async (client) => {
        const view = await inspectCommand(
          {
            ...authorization,
            privacyCeiling: decodePrivacyCeiling({
              version: 1,
              allowedCategories: ["public_scene", "operator_evidence"],
            }),
          },
          result.events[0]!.commandId,
          {
            transactions: new PostgreSqlPersistenceTransactionPort(client),
            events: (reader) =>
              new JournalRangeReader(
                new PostgreSqlJournalRangeSource(client, reader),
                JOURNAL_EVENT_REGISTRY,
              ),
          },
        );
        return view.events.find((event) => event.type === "visitor.decision")?.payload;
      });
    expect(await acts()).toEqual([]);
    const joined = await submit("join");
    expect(await inspect(joined)).toMatchObject({
      point: "welcome",
      choice: "bluff",
      reason: "No model requested",
    });
    expect(calls).toHaveLength(0);
    expect(await acts()).toEqual([action]);
    expect(await inspect(await corner("bad"))).toMatchObject({
      choice: "hide",
      reason: "No usable model answer",
    });
    const cursor = (await read("")).cursor ?? "";
    const fled = await corner("escape");
    expect(await inspect(fled)).toMatchObject({
      actorId: "beacon.master",
      point: "corner",
      choice: "escape",
      reason: "Avoid danger",
    });
    expect(fled.events.map((event) => event.type)).toEqual(["VisitorSpeech"]);
    expect(await acts()).toEqual([]);
    expect((await corner("again")).outcome).toBe("rejected");
    expect((await corner("escape")).events).toEqual(fled.events);
    const feed = JSON.stringify((await read(cursor)).frames);
    expect(feed).not.toContain("Avoid danger");
    expect(feed).not.toContain("visitor.decision");
    expect(
      await sql("SELECT count(*) FROM clockgrove.events WHERE event_type='character.left'"),
    ).toBe("1");
    expect(calls[1]).toMatchObject({
      actor: "beacon.master",
      alias: "resident",
      max: 500,
      request: {
        state: JSON.stringify({ visitor: action.label }),
        options: { response_0: "Run away", response_1: "Bluff", response_2: "Stay quiet" },
      },
    });
    await withClient(fixture.environment, async (client) => {
      const replay = await verifyPartitionReplay(authorization, { ...target, ...route }, "exact", {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      });
      expect(replay.mismatches).toEqual([]);
    });
    expect(calls).toHaveLength(2);
  });
});
