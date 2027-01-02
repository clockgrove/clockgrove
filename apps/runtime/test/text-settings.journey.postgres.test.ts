// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11.4
// test-claim: Settings reads caller privacy/safety, own consent and authorized mute through real
//   dev:world without writes or foreign access.
import { expect, it, onTestFinished, vi } from "vitest";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { parseCommand, runTextClient } from "../../../packages/client/text/text-client.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { FIXTURE_PACK } from "../local/world-pack.js";

it("reads Settings through dev:world with scoped consent, mute, privacy and safety", async () => {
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
  const running = runLocalWorld(
    { pack: FIXTURE_PACK, port: 0, sessionMs: 60_000, safetyRules: ["adults-only-free-text-chat"] },
    ready,
    stopped,
  );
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
    const opaqueActor = 'actor pond "quoted"\\branch';
    const opaqueSession = 'session pond "quoted"\\branch';
    expect(
      parseCommand(
        `settings consent ${JSON.stringify(opaqueActor)} ${JSON.stringify(opaqueSession)}`,
      ),
    ).toEqual({
      kind: "settings",
      read: "consent",
      actorId: opaqueActor,
      sessionId: opaqueSession,
    });
    expect(
      parseCommand(`settings mute ${JSON.stringify(opaqueActor)} ${JSON.stringify(opaqueSession)}`),
    ).toEqual({ kind: "settings", read: "mute", actorId: opaqueActor, sessionId: opaqueSession });
    for (const command of [
      'settings consent "actor""session"',
      'settings mute "actor"tail',
      'settings consent "unfinished',
      'settings mute actor "session"tail',
    ])
      expect(parseCommand(command)).toMatchObject({ kind: "invalid" });
    const post = async (path: string, fields: object) => {
      const response = await fetch(new URL(path, origin), {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, ...scope, ...fields }),
      });
      return { status: response.status, body: await response.json() };
    };
    await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:actor-govern'),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation","private_cognition"]}'
      WHERE principal_id='principal-runtime';`);
    const opened = await post("/v1/runtime/conversations/create", {
      actorId: "fixture.keeper",
      channel: "fake",
      threadId: 'settings "pond"\\thread',
    });
    expect(opened.status).toBe(200);
    const session = decodeConversationSession(opened.body);
    const target = {
      version: 1 as const,
      ...scope,
      actorId: session.actorId,
      sessionId: session.sessionId,
    };
    const consentCommand = `settings consent ${JSON.stringify(session.actorId)} ${JSON.stringify(session.sessionId)}`;
    const muteCommand = `settings mute ${JSON.stringify(session.actorId)} ${JSON.stringify(session.sessionId)}`;
    const printed: string[] = [];
    let credential = owner.credential;
    const consent = {
      enabled: true,
      timezone: "America/Los_Angeles",
      quietHours: { startMinute: 1320, endMinute: 420 },
      budgetLimit: 20,
    };
    const input = async function* () {
      yield "settings";
      yield consentCommand;
      yield muteCommand;
      expect(
        await post("/v1/runtime/deliveries/consent", {
          actorId: session.actorId,
          sessionId: session.sessionId,
          consent,
        }),
      ).toEqual({ status: 200, body: { ...consent, version: 1, reservedUnits: 0 } });
      expect(
        (
          await post("/v1/runtime/actor-mute", {
            actorId: session.actorId,
            sessionId: null,
            muted: true,
          })
        ).status,
      ).toBe(200);
      yield consentCommand;
      yield muteCommand;
      yield `settings mute ${JSON.stringify(session.actorId)}`;
      credential = player.credential;
      yield "settings";
      yield consentCommand;
      yield muteCommand;
      credential = "invalid-credential";
      yield "settings";
      credential = owner.credential;
      yield 'settings consent "unfinished';
      yield "settings consent fixture.keeper";
      yield "settings mute";
      yield consentCommand;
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
    const rows = (label: string) =>
      printed
        .filter((text) => text.startsWith(label))
        .map((text) => JSON.parse(text.slice(label.length)));
    expect(rows("Settings: ")).toEqual([
      {
        version: 1,
        ...scope,
        privacyCeiling: {
          version: 1,
          allowedCategories: [
            "public_scene",
            "operator_evidence",
            "conversation",
            "private_cognition",
          ],
        },
        safety: { rules: ["adults-only-free-text-chat"], freeText: { status: "allowed" } },
        media: {
          picture: { allowed: false, reason: "world_disallows" },
          ambient_sound: { allowed: false, reason: "world_disallows" },
          voice: { allowed: false, reason: "world_disallows" },
          comic_strip: { allowed: false, reason: "world_disallows" },
          gazette: { allowed: false, reason: "world_disallows" },
          video: { allowed: false, reason: "world_disallows" },
        },
      },
      {
        version: 1,
        ...scope,
        privacyCeiling: { version: 1, allowedCategories: ["public_scene", "conversation"] },
        safety: {
          rules: ["adults-only-free-text-chat"],
          freeText: { status: "refused", rule: "adults-only-free-text-chat", claim: "ageVerified" },
        },
        media: {
          picture: { allowed: false, reason: "world_disallows" },
          ambient_sound: { allowed: false, reason: "world_disallows" },
          voice: { allowed: false, reason: "world_disallows" },
          comic_strip: { allowed: false, reason: "world_disallows" },
          gazette: { allowed: false, reason: "world_disallows" },
          video: { allowed: false, reason: "world_disallows" },
        },
      },
    ]);
    expect(rows("Settings consent: ")).toEqual([
      { ...target, consent: null },
      { ...target, consent: { ...consent, version: 1, reservedUnits: 0 } },
      { ...target, consent: { ...consent, version: 1, reservedUnits: 0 } },
    ]);
    expect(rows("Settings mute: ")).toEqual([
      { ...target, muted: false },
      { ...target, muted: true },
      { ...target, sessionId: null, muted: true },
    ]);
    expect(printed).toContain("settings refused: delivery_target_invalid\n");
    expect(printed).toContain("settings refused: authorization_refused\n");
    expect(printed).toContain("settings refused: malformed-token\n");
    expect(printed.filter((text) => text.startsWith("usage: settings"))).toHaveLength(3);
    expect(printed.at(-1)).toContain("settings [consent");
    expect(printed.join("")).not.toContain(owner.credential);
    expect((await sql("SELECT version FROM clockgrove.delivery_consent")).trim()).toBe("1");
    expect((await sql("SELECT count(*) FROM clockgrove.actor_mute_changes")).trim()).toBe("1");
    const world = new WorldClient(origin);
    const signal = new AbortController().signal;
    for (const foreign of [
      { tenantId: decodeOpaqueId("foreign-tenant", "TenantId") },
      { worldId: decodeOpaqueId("foreign-world", "WorldId") },
      { timelineId: decodeOpaqueId("foreign-timeline", "TimelineId") },
      { spaceId: decodeOpaqueId("foreign-space", "SpaceId") },
    ]) {
      await expect(
        world.readSettings(async () => owner.credential, { ...scope, ...foreign }, signal),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        world.readDeliveryConsent(async () => owner.credential, { ...target, ...foreign }, signal),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        world.readActorMute(async () => owner.credential, { ...target, ...foreign }, signal),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(
      world.readDeliveryConsent(
        async () => owner.credential,
        { ...target, sessionId: "absent-session" },
        signal,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      world.readActorMute(
        async () => owner.credential,
        { ...target, actorId: "absent-actor" },
        signal,
      ),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await cleanup();
  }
});
