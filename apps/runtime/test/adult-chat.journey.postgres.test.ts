// Issue 269: in the fixture world, free-text chat needs a trusted issuer's adult-assurance claim
// when the world's safety rule is on, watching does not, and conversations carry the world's AI
// disclosure at the start of a session and every 3 hours after. Real dev:world: PostgreSQL,
// workerd and HTTP.
import { readFileSync } from "node:fs";
import path from "node:path";
import { CONNECTION_TICKET_ROUTE } from "@clockgrove/contracts";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const PACK = path.resolve(import.meta.dirname, "../../../worlds/fixture");
const ACTOR = "beacon.master";
const policy = JSON.parse(
  readFileSync(path.join(PACK, "resources/policies/ai-disclosure.json"), "utf8"),
);
const DISCLOSURE = {
  type: "ai_disclosure",
  protocol: policy.version,
  text: policy.text,
  minorsWarning: policy.minorsWarning,
};

type Fixture = { tools: { psql: string }; environment: Record<string, string> };

/** Starts dev:world over the fixture world and answers its readiness and its database. */
async function world(safetyRules: readonly string[]) {
  let fixture: Fixture | undefined;
  const original = database.withDisposableDatabase;
  const capture = vi
    .spyOn(database, "withDisposableDatabase")
    .mockImplementation((operation: (value: unknown) => Promise<unknown>, options: unknown) =>
      original(async (value: Fixture) => {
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
    { pack: PACK, port: 0, sessionMs: 60_000, safetyRules },
    ready,
    stopped,
  );
  onTestFinished(async () => {
    stop();
    try {
      await running;
    } finally {
      capture.mockRestore();
    }
  });
  const started = await Promise.race([
    readiness,
    running.then(() => {
      throw new Error("dev:world exited before ready");
    }),
  ]);
  capture.mockRestore();
  const post = async (route: string, credential: string, fields: object = {}) => {
    const versioned = route === CONNECTION_TICKET_ROUTE ? {} : { version: 1 };
    const response = await fetch(new URL(route, started.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ ...versioned, ...started.scope, ...fields }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const sql = (text: string) => database.psqlQuery(fixture!.tools, fixture!.environment, text);
  return { ...started, post, sql };
}

it("refuses claimless free-text chat while watching stays open, and discloses AI every 3 hours", async () => {
  const on = await world(["adults-only-free-text-chat"]);
  const { owner: adult, player } = on;
  const refused = {
    status: 403,
    body: {
      error: "safety_claim_missing",
      rule: "adults-only-free-text-chat",
      claim: "ageVerified",
    },
  };
  // A player whose token carries no adult-assurance claim may not chat: not even open a session.
  expect(
    await on.post("/v1/runtime/conversations/create", player.credential, { actorId: ACTOR }),
  ).toEqual(refused);
  expect(
    await on.post("/v1/runtime/talk", player.credential, {
      sessionId: "conversation-none",
      messageId: "talk-claimless",
      text: "Hello, keeper.",
    }),
  ).toEqual(refused);
  expect(
    await on.post("/v1/runtime/say", player.credential, {
      actorId: ACTOR,
      messageId: "say-claimless",
      text: "Hello, keeper.",
    }),
  ).toEqual(refused);
  // Watching the world needs no claim: the scene stream's ticket is still issued.
  const ticket = await on.post(CONNECTION_TICKET_ROUTE, player.credential);
  expect(ticket.status).toBe(200);
  expect(typeof ticket.body.ticket).toBe("string");

  // The token carrying the claim chats; the session carries the world's disclosure from its start.
  const opened = await on.post("/v1/runtime/conversations/create", adult.credential, {
    actorId: ACTOR,
  });
  expect(opened.status).toBe(200);
  expect(opened.body.aiDisclosure).toEqual(DISCLOSURE);
  const sessionId = opened.body.sessionId as string;
  const talk = (messageId: string) =>
    on.post("/v1/runtime/talk", adult.credential, { sessionId, messageId, text: "Hello, keeper." });
  const first = await talk("talk-1");
  expect(first.status).toBe(200);
  expect(first.body.reply).not.toHaveProperty("aiDisclosure");
  // Three hours on: the session and its first turn are moved back in stored time (as the
  // database's owner, past the triggers that keep messages immutable).
  await on.sql(
    `SET session_replication_role = replica;
     UPDATE clockgrove.conversation_sessions SET created_at = created_at - interval '3 hours' WHERE session_id = '${sessionId}';
     UPDATE clockgrove.conversation_messages SET created_at = created_at - interval '3 hours' WHERE session_id = '${sessionId}';`,
  );
  const later = await talk("talk-2");
  expect(later.status).toBe(200);
  expect((later.body.reply as Record<string, unknown>).aiDisclosure).toEqual(DISCLOSURE);
  expect(later.body.message).not.toHaveProperty("aiDisclosure");
  expect((await talk("talk-3")).body.reply).not.toHaveProperty("aiDisclosure");
  const transcript = await on.post("/v1/runtime/conversations/read", adult.credential, {
    sessionId,
    afterSequence: 0,
    limit: 100,
  });
  expect(
    (transcript.body.messages as { messageId: string; aiDisclosure?: unknown }[]).map(
      ({ messageId, aiDisclosure }) => [messageId, aiDisclosure ?? null],
    ),
  ).toEqual([
    ["talk-1", null],
    ["talk-1:reply", null],
    ["talk-2", null],
    ["talk-2:reply", DISCLOSURE],
    ["talk-3", null],
    ["talk-3:reply", null],
  ]);
  // The policy is matched on its decoded type, not on its bytes: stored with the type's dot
  // escaped (valid JSON, which admission accepts), it still words the disclosure.
  await on.sql(
    `SET session_replication_role = replica;
     UPDATE clockgrove_birth.pack_artifact_resources SET content = escaped, sha256 = encode(sha256(escaped),'hex')
       FROM (SELECT path AS escaped_path, convert_to(replace(convert_from(content,'UTF8'),
               '"clockgrove.ai-disclosure-policy"','"clockgrove\\u002eai-disclosure-policy"'),'UTF8') AS escaped
               FROM clockgrove_birth.pack_artifact_resources WHERE resource_kind = 'policies') AS rewritten
      WHERE resource_kind = 'policies' AND path = escaped_path;`,
  );
  const escaped = await on.post("/v1/runtime/conversations/create", adult.credential, {
    actorId: ACTOR,
  });
  expect(escaped.body.aiDisclosure).toEqual(DISCLOSURE);

  // With the rule off, the same claimless player chats.
  const off = await world([]);
  const own = await off.post("/v1/runtime/conversations/create", off.player.credential, {
    actorId: ACTOR,
  });
  expect(own.status).toBe(200);
  const answered = await off.post("/v1/runtime/talk", off.player.credential, {
    sessionId: own.body.sessionId,
    messageId: "talk-off",
    text: "Hello, keeper.",
  });
  expect(answered.status).toBe(200);
}, 120_000);
