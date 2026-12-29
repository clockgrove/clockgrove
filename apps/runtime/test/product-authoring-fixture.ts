import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { decodeBrowserScope, decodeLivingScene, decodeOpaqueId } from "@clockgrove/contracts";
import { expect } from "vitest";
import type { WorldAccess, WorldClient } from "../../../packages/client/src/index.js";
import type { RuntimeStateView } from "../src/inspector.js";

export function showcaseOwner(
  client: WorldClient,
  owner: WorldAccess,
  ready: Record<string, unknown>,
) {
  const scope = decodeBrowserScope(owner.scope);
  const signal: globalThis.AbortSignal = new AbortController().signal;
  const status = (): ReturnType<WorldClient["readWorldStatus"]> =>
    client.readWorldStatus(owner.credential, scope, signal);
  const publicRequest = async (endpoint: string, body: object) => {
    const response = await fetch(`${client.origin}/v1/runtime/${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await owner.credential()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ schemaVersion: 1, ...scope, ...body }),
    });
    const value = await response.json();
    expect(response.status, JSON.stringify(value)).toBe(200);
    return decodeCanonicalNode(value);
  };
  const placement = async () =>
    ((await publicRequest("runtime-state", {})) as RuntimeStateView).placement.value;
  const ownerPrincipal = (ready.owner as { principalId: string }).principalId;
  const command = async (
    key: string,
    ...[type, payload]:
      | ["world.weather.set", { schemaVersion: 2; rainIntensity: number }]
      | [
          "world.advance",
          { schemaVersion: 1; targetTime: bigint; maxInputs: number; maxEvents: number },
        ]
  ) => {
    const current = await placement();
    return publicRequest("commands", {
      routingEpoch: String(current.routingEpoch),
      authorityEpoch: String(current.routingEpoch),
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId: key,
        type,
        target: {
          version: 1,
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          kind: "world",
          id: scope.worldId,
        },
        expected: { partitionRevision: current.projectionRevision },
        issuedAt: new Date().toISOString(),
        context: { version: 1, correlationId: key, requestId: key },
        attribution: { effectiveActorId: ownerPrincipal, causalRootActionId: key },
        payload,
      }),
    });
  };
  const settle = async () => {
    const currentTime = (await status()).clock.simulationTime;
    const settled = await fetch((ready.clock as { advance: string }).advance, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await owner.credential()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...scope, throughMs: Number(currentTime) }),
    });
    const settledBody = await settled.json();
    expect(settled.status, JSON.stringify(settledBody)).toBe(200);
    expect(settledBody).toMatchObject({
      simulationTime: currentTime,
      complete: true,
    });
    return settledBody;
  };
  return { scope, signal, status, placement, command, settle };
}

export async function authorPreview(
  client: WorldClient,
  owner: WorldAccess,
  ready: Record<string, unknown>,
) {
  const author = ready.author as { principalId: string; credential: string };
  const credential = async () => author.credential;
  const { scope, signal, status, placement, command, settle } = showcaseOwner(client, owner, ready);
  const scene = async (timelineId = scope.timelineId) => {
    const answer = await client.interact(
      { ...owner, scope: { ...scope, timelineId } },
      "/v1/runtime/scene",
      {},
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return decodeLivingScene(answer.body);
  };
  expect(
    await command("product-influence-rain", "world.weather.set", {
      schemaVersion: 2,
      rainIntensity: 9000,
    }),
  ).toMatchObject({ outcome: "committed" });
  // The showcase has one scheduled command due at its current simulation time.
  expect(await settle()).toMatchObject({ commands: 1 });
  const before = await status();
  const liveBefore = await scene();
  const environment = {
    phase: "dusk",
    lightBand: "dim",
    temperatureBand: "mild",
    dayLengthMs: "86400000",
    timeOfDayMs: "86150000",
  };
  expect(liveBefore.weather).toEqual({ rainIntensity: 9000, environment });
  const head = await placement();
  const changeset = {
    changesetId: "product-rain",
    intentSummary: "Preview rain without changing the live showcase.",
    source: { kind: "hand-authored", authorRef: author.principalId },
    base: {
      timelineId: scope.timelineId,
      heads: [{ partitionId: head.partitionId, revision: head.projectionRevision }],
    },
    requiredGrants: [{ grant: "world.author.resources" }],
    operations: [
      {
        opId: "rain",
        action: "seed",
        kind: "environment",
        field: "weather.rainIntensity",
        value: 2500,
      },
    ],
    assumptions: [],
    questions: [],
    expectedEffects: [],
    risks: [],
    compiler: { name: "hand", version: "1" },
  };
  const request = {
    version: 1 as const,
    ...scope,
    applicationRunId: decodeOpaqueId("p".repeat(163), "RunId"),
    changeset: encodeCanonicalNode(changeset),
  };
  return {
    author,
    credential,
    scope,
    signal,
    changeset,
    request,
    apply: async () => {
      const [preview, overlappingRetry] = await Promise.all([
        client.startAuthoringWorkflow(credential, request, signal),
        client.startAuthoringWorkflow(credential, request, signal),
      ]);
      expect(overlappingRetry).toEqual(preview);
      expect(preview.snapshot.state).toBe("preview_ready");
      expect(preview.snapshot.evidence.previewReceipts).toHaveLength(1);
      expect(preview.snapshot.evidence.branchTimelineId).toMatch(/^branch:/u);
      expect(preview.snapshot.evidence.comparisonHash).toBeUndefined();
      const branch = preview.snapshot.evidence.branchTimelineId!;
      expect((await scene(branch)).weather).toEqual({ rainIntensity: 2500, environment });
      expect((await scene()).weather).toEqual(liveBefore.weather);
      expect(
        await client.inspectCommand(
          owner.credential,
          { ...scope, timelineId: branch },
          preview.snapshot.evidence.previewReceipts![0]!,
          signal,
        ),
      ).toEqual({
        commandId: preview.snapshot.evidence.previewReceipts![0],
        status: "committed",
      });
      expect(await client.startAuthoringWorkflow(credential, request, signal)).toEqual(preview);
      expect(
        await client.readAuthoringWorkflow(
          credential,
          { ...scope, version: 1, applicationRunId: request.applicationRunId },
          signal,
        ),
      ).toEqual(preview);
      const after = await status();
      expect({ revision: after.revision, clock: after.clock, feed: after.feed }).toEqual({
        revision: before.revision,
        clock: before.clock,
        feed: before.feed,
      });
      return { preview, liveWeather: liveBefore.weather };
    },
  };
}
