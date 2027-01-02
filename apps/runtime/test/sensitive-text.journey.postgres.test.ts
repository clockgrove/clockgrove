// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6.4
// test-claim: A card number, IBAN, private key or API key sent through any private-world,
//   shared-space or member door with models off is refused with its category, spends no turn and is
//   found in no answer, log, exported trace, game file or database row, while the pack's own code
//   passes. Card-shaped call keys replay without leaking, and other secrets remain barred.
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { worldDatabase } from "./admin-sql.js";
import {
  eventClient,
  guestScope,
  guestWorlds,
  narrator,
  sharedOnce,
} from "./guest-shared-world.js";

// Every key- or armour-shaped string is assembled at run time; cards are published issuer test numbers.
const dashes = "-".repeat(5);
const cardDigits = ["4111", "1111", "1111", "1111"];
const card = cardDigits.join(" ");
const iban = ["GB82", "WEST", "1234", "5698", "7654", "32"];
const otherIban = ["DE89", "3704", "0044", "0532", "0130", "00"];
const aws = ["AKIA", "Z".repeat(4), "Q7XM", "2WPK", "9RTV"].join("");
const github = ["ghp", "_", "Zq7".repeat(12)].join("");
const keyHeader = `${dashes}BEGIN OPENSSH ${["PRIVATE", "KEY"].join(" ")}${dashes}`;
const keyBody = "Zq7Xw4".repeat(8);
const privateKey = `${keyHeader}\n${keyBody}\n${dashes}END OPENSSH PRIVATE KEY${dashes}`;
/** The pack author's puzzle code: a published Mastercard test number, written into the narrator voice. */
const authored = "5555555555554444";
/** A second puzzle code, API-key shaped, written at the start of a line of the same voice. */
const authoredKey = ["glpat", "-", "Vq3Rt8".repeat(3), "Vq"].join("");

const secrets = [
  cardDigits.join(""),
  card,
  cardDigits.join("-"),
  iban.join(""),
  iban.join(" "),
  otherIban.join(""),
  otherIban.join(" "),
  aws,
  github,
  keyHeader,
  keyBody,
];

const refusal = (category: string) => ({
  error: "sensitive-text",
  category,
  reason: expect.any(String),
});
async function filesUnder(directory: string): Promise<{ path: string; bytes: Buffer }[]> {
  const files: { path: string; bytes: Buffer }[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(path)));
    else if (entry.isFile()) files.push({ path, bytes: await readFile(path) });
  }
  return files;
}

it("refuses card numbers, bank accounts, keys and API keys on every visitor door, keeps none of them, and lets the pack's own code through", {
  timeout: 180_000,
}, async ({ onTestFinished }) => {
  // Everything the world prints, by console or by the process streams.
  const printed: string[] = [];
  const restore: (() => void)[] = [];
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[name];
    console[name] = (...args: unknown[]) => {
      printed.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
      original.apply(console, args);
    };
    restore.push(() => {
      console[name] = original;
    });
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      printed.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString());
      return (original as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as typeof stream.write;
    restore.push(() => {
      stream.write = original;
    });
  }
  onTestFinished(() => {
    for (const undo of restore) undo();
  });

  // Every trace and metric the world exports over OTLP, to a local collector.
  const exported: string[] = [];
  const collector = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    exported.push(`${request.url} ${body}`);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((ready) => collector.listen(0, "127.0.0.1", ready));
  onTestFinished(() => {
    collector.close();
    vi.unstubAllEnvs();
  });
  vi.stubEnv(
    "TELEMETRY_OTLP_ENDPOINT",
    `http://127.0.0.1:${(collector.address() as AddressInfo).port}`,
  );
  vi.stubEnv("TELEMETRY_OTLP_HEADERS", undefined);

  const start = await guestWorlds(onTestFinished);
  const voice = {
    id: "quiet",
    style: `Measured. The vault opens to ${authored}.\n${authoredKey} opens the gate.`,
  };
  const open = await start("open", true, undefined, {
    time: "either",
    policy: { narrator: { ...narrator, voices: [voice] } },
  });
  const { world, call, fixture, state } = open;
  if (fixture === undefined) throw new Error("the shared world has no database fixture");
  const answered: string[] = [];
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${world.origin}${path}`, init);
    const text = await response.text();
    answered.push(text);
    return { status: response.status, body: JSON.parse(text) };
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    answered.push(result.text, JSON.stringify(result.structured ?? null));
    return result;
  };
  const bearer = (token: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    ...extra,
  });

  const contextOf = async (credential: string, place: object) =>
    (
      (
        await send("/v1/runtime/visitors/state", {
          method: "POST",
          headers: bearer(credential),
          body: JSON.stringify({ remember: false, version: 1, ...place }),
        })
      ).body as { command: Record<string, string> }
    ).command;

  // A private world over both doors. A refused act leaves the player's revision and look intact.
  const startKey = cardDigits.join("-");
  const guest = (await tool("play_start", { key: startKey })).value.token;
  const begin = () => tool("play_start", { token: guest, key: startKey, time: "play" });
  const first = await begin();
  expect(first.error).toBe(false);
  const started = (await begin()).value;
  expect(started.world).toEqual(first.value.world);
  const { token } = started;
  expect(started.narrator.voices[0].style).toContain(authored);
  const own = await guestScope(world.origin, token);
  expect(own.worldId).toBe(started.world.worldId);
  expect(own.worldId).not.toBe(world.scope.worldId);
  const listener = (await tool("play_join", { invitation: started.invitation })).value;
  const snapshot = async () => ({
    context: await contextOf(token, own),
    look: (await tool("play_look", { token })).value.look,
  });
  const before = await snapshot();
  const say = (text: string) =>
    send("/v1/runtime/commands", {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify(
        visitorRequest(own as never, before.context, { kind: "say", text }).body,
      ),
    });
  expect(await say(`My card is ${card}.`)).toEqual({ status: 422, body: refusal("payment-card") });

  const attempt = await tool("play_act", { token, words: `Carve ${github} into the desk.` });
  const speak = await tool("play_act", {
    token,
    action: { kind: "say", text: otherIban.join(" ") },
  });
  for (const [result, category] of [
    [attempt, "api-key"],
    [speak, "bank-account"],
  ] as const) {
    expect(result.value.outcome).toMatchObject({
      status: "refused",
      code: "sensitive-text",
      category,
    });
  }
  expect(await snapshot()).toEqual(before);

  // The shared space over the guest MCP and its own HTTP command route.
  const a = (await tool("play_join")).value;
  const b = (await tool("play_join")).value;
  const scope = await guestScope(world.origin, a.token);
  const guestContext = await contextOf(a.token, scope);
  const memberContext = await contextOf(world.player.credential, world.scope);
  // The local player is refused admission to the member /mcp (403); the owner is the member there.
  const ownerContext = await contextOf(world.owner.credential, world.scope);
  const keyed = await tool("say", { token: a.token, text: "Hello.", key: aws });
  expect(keyed.value).toMatchObject({ error: "sensitive-text", category: "api-key" });
  const shared = [
    [await tool("say", { token: a.token, text: `Card ${card}` }), "payment-card"],
    [await tool("emote", { token: a.token, text: iban.join("") }), "bank-account"],
    [
      await tool("whisper", { token: a.token, personId: b.personaId, text: privateKey }),
      "private-key",
    ],
    [await tool("attempt", { token: a.token, text: `Use ${aws}.` }), "api-key"],
  ] as const;
  for (const [result, category] of shared) {
    expect(result.value.outcome).toMatchObject({
      status: "refused",
      code: "sensitive-text",
      category,
    });
  }
  const { body: guestSay } = visitorRequest(scope as never, guestContext, {
    kind: "say",
    text: cardDigits.join(""),
  });
  expect(
    await send("/v1/runtime/commands", {
      method: "POST",
      headers: bearer(a.token),
      body: JSON.stringify(guestSay),
    }),
  ).toEqual({ status: 422, body: refusal("payment-card") });
  // A detail in the caller's own request ID refuses the command too, and reaches no log.
  const { body: plainSay } = visitorRequest(scope as never, guestContext, {
    kind: "say",
    text: "Hello there.",
  });
  const command = decodeCanonicalNode(plainSay.command) as { context: Record<string, unknown> };
  command.context = { ...command.context, requestId: otherIban.join("") };
  expect(
    await send("/v1/runtime/commands", {
      method: "POST",
      headers: bearer(a.token),
      body: JSON.stringify({ ...plainSay, command: encodeCanonicalNode(command) }),
    }),
  ).toEqual({ status: 422, body: refusal("bank-account") });

  // A member's conversations and Say over HTTP, and its command over the member /mcp.
  const member = (path: string, fields: object) =>
    send(path, {
      method: "POST",
      headers: bearer(world.player.credential),
      body: JSON.stringify({ version: 1, ...world.scope, ...fields }),
    });
  const memberSends = [
    [await member("/v1/runtime/visitors/media-search", { words: card }), "payment-card"],
    [await member("/v1/runtime/private-worlds/start", { key: aws }), "api-key"],
    [
      await member("/v1/runtime/say", { actorId: "beacon.desk", messageId: aws, text: "Hi" }),
      "api-key",
    ],
    [
      await member("/v1/runtime/conversations/create", {
        actorId: "beacon.desk",
        title: `Card ${card}`,
      }),
      "payment-card",
    ],
    [
      await member("/v1/runtime/conversations/title", {
        sessionId: "session-sensitive",
        title: iban.join(" "),
      }),
      "bank-account",
    ],
    [
      await member("/v1/runtime/talk", {
        sessionId: "session-sensitive",
        messageId: "message-1",
        text: `My key is ${aws}`,
      }),
      "api-key",
    ],
    [
      await member("/v1/runtime/say", {
        actorId: "beacon.desk",
        messageId: "say-1",
        text: privateKey,
      }),
      "private-key",
    ],
  ] as const;
  for (const [response, category] of memberSends) {
    expect(response).toEqual({ status: 422, body: refusal(category) });
  }
  const signed = eventClient("member");
  await signed.client.connect(
    new StreamableHTTPClientTransport(new URL(world.mcpUrl), {
      authProvider: { token: async () => world.owner.credential },
    }),
  );
  try {
    const { body: memberSay } = visitorRequest(world.scope as never, ownerContext, {
      kind: "say",
      text: github,
    });
    // command_submit takes an ordinary command; the MCP route sets the member's identity itself.
    const { requireVisitorIdentity: _, ...ordinary } = memberSay;
    const submitted = await signed.client.callTool({
      name: "command_submit",
      arguments: ordinary,
    });
    const text = (submitted.content as { text: string }[])[0]!.text;
    answered.push(text);
    expect(submitted.isError).toBe(true);
    expect(JSON.parse(text)).toEqual({
      ok: false,
      status: 422,
      code: "sensitive-text",
      category: "api-key",
    });
  } finally {
    await signed.client.close();
  }

  // No refusal spent a turn: the shared partition is where it was and nobody heard anything.
  expect((await contextOf(a.token, scope)).partitionRevision).toBe(guestContext.partitionRevision);
  expect((await contextOf(world.player.credential, world.scope)).partitionRevision).toBe(
    memberContext.partitionRevision,
  );
  expect((await contextOf(world.owner.credential, world.scope)).partitionRevision).toBe(
    ownerContext.partitionRevision,
  );
  expect((await tool("wait", { token: b.token })).value.speech).toEqual([]);

  // The pack's own code is the author's, so it passes on both doors.
  expect((await say(`The vault opens to ${authored}.`)).status).toBe(200);
  expect((await tool("wait", { token: listener.token })).value.speech).toEqual([
    expect.objectContaining({ kind: "say", text: `The vault opens to ${authored}.` }),
  ]);
  const sharedSaid = await tool("say", { token: a.token, text: `Try ${authored}.` });
  expect(sharedSaid.value.outcome).toMatchObject({ status: "committed" });
  // The installed pack is read as decoded strings, so a code after a line break is the author's too.
  const keySaid = await tool("say", { token: a.token, text: `Try ${authoredKey}.` });
  expect(keySaid.value.outcome).toMatchObject({ status: "committed" });
  // A random command ID can hold a card-valid digit run; joined to the rest of the ID it is not a
  // card number, so the command goes ahead.
  const { body: idSay } = visitorRequest(scope as never, await contextOf(a.token, scope), {
    kind: "say",
    text: "Hello again.",
  });
  const idCommand = decodeCanonicalNode(idSay.command) as Record<string, unknown>;
  idCommand.commandId = "ebda37f3-1942-7b81-9d44-688465031443";
  expect(
    await send("/v1/runtime/commands", {
      method: "POST",
      headers: bearer(a.token),
      body: JSON.stringify({ ...idSay, command: encodeCanonicalNode(idCommand as never) }),
    }),
  ).toMatchObject({ status: 200 });

  const act = () =>
    tool("play_act", { token: a.token, words: sharedOnce, key: cardDigits.join("") });
  const acted = await act();
  expect(acted.value.outcome.status).toBe("committed");
  expect((await act()).value).toEqual(acted.value);
  const mixed = await tool("play_act", {
    token: a.token,
    words: sharedOnce,
    key: `${card} ${aws}`,
  });
  expect(mixed.value).toMatchObject({ error: "sensitive-text", category: "api-key" });

  // The detail is nowhere: not in any answer, anything printed, the private game files or the database.
  const files = await filesUnder(state);
  expect(files.length).toBeGreaterThan(0);
  const sql = await worldDatabase(fixture.runtime);
  const tables = (
    await sql(
      `SELECT quote_ident(table_schema) || '.' || quote_ident(table_name)
         FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`,
    )
  ).split("\n");
  expect(tables.length).toBeGreaterThan(50);
  const inDatabase = async (needles: readonly string[]) => {
    // A bytea column renders as hex in a row's text.
    const forms = needles.flatMap((needle) => [needle, Buffer.from(needle).toString("hex")]);
    const array = `ARRAY[${forms.map((form) => `'${form.replaceAll("'", "''")}'`).join(",")}]`;
    const found = await sql(
      tables
        .map(
          (table) =>
            `SELECT '${table}', needle FROM unnest(${array}) AS needle
              WHERE EXISTS (SELECT 1 FROM ${table} AS r WHERE strpos(r::text, needle) > 0)`,
        )
        .join("\nUNION ALL\n"),
    );
    return found === "" ? [] : found.split("\n");
  };
  // The search reaches the journal and the installed pack's bytes: the authored code is found there.
  expect(await inDatabase([authored])).toEqual(
    expect.arrayContaining([
      `clockgrove.journal_events|${authored}`,
      `clockgrove_birth.pack_artifact_resources|${Buffer.from(authored).toString("hex")}`,
    ]),
  );
  // The search reaches the exported traces: the turns the world played were traced.
  expect(exported.some((body) => body.startsWith("/v1/traces "))).toBe(true);
  const leaks = {
    traces: secrets.filter((secret) => exported.some((text) => text.includes(secret))),
    answered: secrets.filter((secret) => answered.some((text) => text.includes(secret))),
    printed: secrets.filter((secret) => printed.some((text) => text.includes(secret))),
    files: files.flatMap(({ path, bytes }) =>
      secrets.filter((secret) => bytes.includes(secret)).map((secret) => `${path}: ${secret}`),
    ),
    database: await inDatabase(secrets),
  };
  expect(leaks).toEqual({ traces: [], answered: [], printed: [], files: [], database: [] });
});

it("keeps secret checks on call keys and card checks on player words and names", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("open", true);
  const { token } = (await call("play_join")).value;
  for (const [key, category] of [
    [aws, "api-key"],
    [keyHeader, "private-key"],
    [iban.join(""), "bank-account"],
  ] as const) {
    for (const result of [
      await call("play_act", { token, key, words: "Wave." }),
      await call("play_start", { token, key }),
    ])
      expect(result.value).toMatchObject({ error: "sensitive-text", category });
  }
  const act = await call("play_act", { token, key: "wave", words: `Write ${card}.` });
  expect(act.value.outcome).toMatchObject({
    status: "refused",
    code: "sensitive-text",
    category: "payment-card",
  });
  const start = await call("play_start", { token, key: "home", name: card });
  expect(start.value).toMatchObject({ error: "sensitive-text", token: expect.any(String) });
});
