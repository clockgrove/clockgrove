import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("restricts fixture probes, refuses a corrupted R2 spill before rollback and fences the superseded route after eviction", async () => {
  if (!isNativeWorldOwnerChild()) {
    return runNativeWorldOwnerProcess(
      "apps/runtime/test/qualification.journey.postgres.test.ts",
      "fixture/reference",
    );
  }
  await withNativeWorldOwner(async (owner) => {
    const candidate = "a".repeat(40);
    const routes = async (phase: "start" | "finish", sha = candidate, probe = "routes") => {
      const response = await owner.fetch(
        new Request(
          new URL(`/v1/runtime/qualification/wave3/${probe}/${phase}`, await owner.origin()),
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${await owner.token("local-reader-session")}`,
              "content-type": "application/json",
              "x-qualification-candidate": sha,
            },
            body: JSON.stringify(owner.scope),
          },
        ),
      );
      return { status: response.status, body: await response.json() };
    };
    expect(await routes("start")).toEqual({
      status: 403,
      body: { error: "qualification_refused" },
    });
    expect((await routes("start", candidate, "deployment")).status).toBe(403);
    const endpoint = "/v1/runtime/qualification/wave2";
    expect((await owner.request(endpoint, owner.scope)).status).toBe(403);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-operate') WHERE principal_id = 'principal-runtime'",
    );
    expect((await owner.request(endpoint, owner.scope, "outsider-session-token")).status).toBe(403);
    expect(await owner.request(endpoint, owner.scope)).toEqual({
      status: 200,
      body: { byteLength: 131073, verified: true, corruption: "hash" },
    });
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE 'qualification-wave2-%'",
      ),
    ).toBe("0");
    const failed = { status: 500, body: { error: "qualification_failed" } };
    expect(await routes("finish")).toEqual(failed);
    const before = await routes("start");
    expect(before).toMatchObject({
      status: 200,
      body: {
        current: {
          route: expect.stringMatching(/^v1-space-[a-f0-9]{64}$/u),
          guard: "current",
          version: "hosted only",
          checkpoint: { candidate, nonce: expect.any(String) },
        },
        superseded: { route: expect.stringMatching(/^v0-space-[a-f0-9]{64}$/u), guard: "refused" },
        locationHint: "wnam",
      },
    });
    const saved = before.body as {
      current: { instance: string; checkpoint: unknown };
      superseded: { checkpoint: unknown };
    };
    expect(await routes("finish")).toEqual(failed);
    await owner.hibernateSpace();
    expect(await routes("finish", "b".repeat(40))).toEqual(failed);
    const after = await routes("finish");
    expect(after).toMatchObject({
      status: 200,
      body: {
        current: {
          guard: "current",
          version: "hosted only",
          instance: expect.any(String),
          checkpoint: saved.current.checkpoint,
        },
        superseded: { guard: "refused", checkpoint: saved.superseded.checkpoint },
      },
    });
    expect(after.body).not.toMatchObject({ current: { instance: saved.current.instance } });

    // SpaceDO eviction alone leaves Miniflare's original Workflow invocation alive.
    expect((await routes("start", candidate, "deployment")).status).toBe(200);
    await owner.hibernateSpace();
    expect(await routes("finish", candidate, "deployment")).toEqual(failed);

    const deployment = await routes("start", candidate, "deployment");
    expect(deployment).toEqual({
      status: 200,
      body: { candidate, nonce: expect.any(String), version: "hosted only", workflow: "waiting" },
    });
    expect(await routes("finish", candidate, "deployment")).toEqual(failed);
    await owner.hibernateSpace();
    expect(await owner.request("/qualification/restart-wait", deployment.body)).toEqual({
      status: 200,
      body: { restarted: true },
    });
    expect(await routes("finish", candidate, "deployment")).toEqual({
      status: 200,
      body: {
        candidate,
        nonce: (deployment.body as { nonce: string }).nonce,
        version: "hosted only",
        workflow: "replayed",
      },
    });
  });
});
