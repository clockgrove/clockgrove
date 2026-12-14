import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { decodeBrowserScope, decodeLivingScene, decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import type { RuntimeStateView } from "../src/inspector.js";
import { withScenario } from "./dev-world-scenario-fixture.js";

it("authors an applied preview through the public SDK with scoped authority and exact retries", async () => {
  await withScenario("showcase", async (client, owner, ready) => {
    const author = ready.author as { principalId: string; credential: string };
    const guide = ready.guide as { credential: string };
    const investigator = ready.investigator as { principalId: string; credential: string };
    const credential = async () => author.credential;
    const scope = decodeBrowserScope(owner.scope);
    const signal = new AbortController().signal;
    const status = () => client.readWorldStatus(owner.credential, scope, signal);
    const scene = async (timelineId = scope.timelineId) => {
      const answer = await client.interact(
        { ...owner, scope: { ...scope, timelineId } },
        "/v1/runtime/scene",
        {},
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return decodeLivingScene(answer.body);
    };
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
    const command = async (key: string, type: string, payload: object) => {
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
    expect(
      await command("product-influence-rain", "world.weather.set", {
        schemaVersion: 2,
        rainIntensity: 9000,
      }),
    ).toMatchObject({ outcome: "committed" });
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
      // The showcase has one scheduled command due at its current simulation time.
      commands: 1,
      complete: true,
    });
    const before = await status();
    const liveBefore = await scene();
    expect(liveBefore.weather).toEqual({ rainIntensity: 9000 });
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
    for (const applicationRunId of ["product/run", "p".repeat(164)]) {
      const invalid = await client.interact(
        { credential, scope },
        "/v1/runtime/authoring-workflow/start",
        { ...request, applicationRunId },
      );
      expect({ status: invalid.status, body: invalid.body }).toEqual({
        status: 400,
        body: { error: "invalid_inspection_request" },
      });
      const absent = await client.interact(
        { credential, scope },
        "/v1/runtime/authoring-workflow",
        { version: 1, applicationRunId },
      );
      expect({ status: absent.status, body: absent.body }).toEqual({
        status: 403,
        body: { error: "authorization_refused" },
      });
    }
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
    expect((await scene(branch)).weather).toEqual({ rainIntensity: 2500 });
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
    const refused = { status: 403, body: { error: "authorization_refused" } };
    const call = async (token: string, body: object, accessScope = scope) => {
      const answer = await client.interact(
        { credential: async () => token, scope: accessScope },
        "/v1/runtime/authoring-workflow/start",
        body,
      );
      return { status: answer.status, body: answer.body };
    };
    const { version: _, tenantId: _t, worldId: _w, timelineId: _l, spaceId: _s, ...body } = request;
    expect(await call(guide.credential, body)).toEqual(refused);
    expect(
      await call(author.credential, {
        ...body,
        changeset: encodeCanonicalNode({ ...changeset, intentSummary: "Changed retry" }),
      }),
    ).toEqual(refused);
    expect(
      await call(investigator.credential, {
        ...body,
        changeset: encodeCanonicalNode({
          ...changeset,
          source: { kind: "hand-authored", authorRef: investigator.principalId },
        }),
      }),
    ).toEqual(refused);
    expect(
      await call(author.credential, body, {
        ...scope,
        spaceId: decodeOpaqueId("fixture.zz-household-store", "SpaceId"),
      }),
    ).toEqual(refused);
    expect(await client.startAuthoringWorkflow(credential, request, signal)).toEqual(preview);
  });
});
