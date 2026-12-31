import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { marked } from "marked";
import ts from "typescript";
import { checkFeatureLists } from "./check-feature-lists.mjs";
import { checkSimulatorActs } from "./check-simulator-acts.mjs";

// A feature merge fixture runs checkFeatureLists alone with just the play directory.
// The repository rule checks the entire connector as well.
export async function checkFeatures(root) {
  await checkFeatureLists(root);
  await checkLivingPages(root);
  await checkSimulatorActs(root);
}

// Only these registrations require the separate game engine. New tools need a page by default.
const gameOnly = new Set([
  "act",
  "game_media",
  "game_media_appeal",
  "game_media_appeal_status",
  "game_media_bring",
  "game_media_delete",
  "game_media_send",
  "hint",
  "invite",
  "join_game",
  "leave_game",
  "look",
  "recap",
  "remove_visitor",
  "resume_game",
  "start_game",
  "turn_media",
  "wait_for_perceptions",
  "why",
  "withdraw_invitation",
]);

function sections(tokens) {
  const entries = new Map();
  let title;
  for (const token of tokens) {
    if (token.type === "heading" && token.depth === 2) {
      title = token.text;
      assert(!entries.has(title), `Repeated section: ${title}`);
      entries.set(title, "");
    } else if (title && ["paragraph", "list", "table"].includes(token.type)) {
      entries.set(title, entries.get(title) + token.raw);
    }
  }
  return entries;
}

// A player's app never meets these: the owner's media route, and the connector tools that operate a
// world for signed-in members. Each entry names the only files that give its codes.
const ownerOnly = new Map([
  ["player-media-owner.ts", ["invalid_request", "media_owner_refused"]],
  ["world-mcp-commands.ts", ["command_rate_limited", "command_refused", "command_unavailable"]],
  ["world-mcp-operations.ts", ["changesets_unavailable_until_wave_7", "operation_unavailable"]],
  ["world-mcp-reads.ts", ["read_unavailable"]],
]);

// Follow the wire fields and refusal helpers in living handlers. Two modules also
// serve unrelated APIs, so inspect just their living handlers and refusal helpers.
function serviceRefusals(root) {
  const runtime = path.join(root, "apps/runtime/src");
  const codes = new Map();
  let current;
  const refusals = {
    add(code) {
      if (!codes.has(code)) codes.set(code, new Set());
      codes.get(code).add(current);
    },
  };
  const uploads = new Set();
  const maps = new Map([
    ["MODERATION_REASONS", refusals],
    ["SEND_REFUSALS", refusals],
    ["CHECK_REFUSED", uploads],
    ["NOT_CHECKED", uploads],
    ["NOT_KEPT", uploads],
  ]);
  function collect(value) {
    if (!value) return;
    value = ts.skipOuterExpressions(value);
    if (
      ts.isCallExpression(value) &&
      ts.isIdentifier(value.expression) &&
      value.expression.text === "String"
    )
      collect(value.arguments[0]);
    if (ts.isStringLiteralLike(value)) refusals.add(value.text);
    if (ts.isConditionalExpression(value)) {
      collect(value.whenTrue);
      collect(value.whenFalse);
    }
    if (
      ts.isBinaryExpression(value) &&
      value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    )
      collect(value.right);
  }
  function visit(node) {
    if (ts.isPropertyAssignment(node) && ["error", "code"].includes(node.name.text))
      collect(node.initializer);
    if (
      ts.isNewExpression(node) &&
      ["EventsError", "EditionRefusedError"].includes(node.expression.text)
    )
      collect(node.arguments?.[0]);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (["refused", "refuse", "refusal"].includes(name)) collect(node.arguments[1]);
      // MCP file refusals put the message after the request ID and status.
      if (name === "failure" || name === "refusal") collect(node.arguments[2]);
      if (["leaderRefusal", "notTaken"].includes(name)) collect(node.arguments[0]);
    }
    // Guest talk and media handlers return refusal codes from map keys.
    if (ts.isVariableDeclaration(node) && maps.has(node.name.text)) {
      const map = ts.skipOuterExpressions(node.initializer);
      assert(ts.isObjectLiteralExpression(map));
      const target = maps.get(node.name.text);
      for (const property of map.properties) target.add(property.name.text);
      maps.delete(node.name.text);
    }
    ts.forEachChild(node, visit);
  }
  const handlers = new Map([
    ["private-games.ts", ["carryRequest"]],
    [
      "worker.ts",
      [
        "addressed",
        "freeTextSafety",
        "guestTalk",
        "observationRefusal",
        "route",
        "submitWorldCommand",
        "worldCommand",
        "worldCommandFailure",
      ],
    ],
  ]);
  const files = globSync(
    [
      "guest-tools/*.ts",
      "routes/groups/{away,commands,games,left,looking,media,models,news,notebook,perceiving,plots,privateworlds,search,talking,turns}.ts",
      "{gazette,guest-admission,guest-mcp*,guest-shared,guest-talk,living-*,mcp-file,member-play*,notebook,personal-details,player-media*,private-worlds,request-admission,sensitive-text,visitor-*,world-mcp-*,world-news,world-passes}.ts",
    ],
    { cwd: runtime },
  );
  for (const file of [...files, ...handlers.keys()]) {
    current = file;
    const source = ts.createSourceFile(
      file,
      readFileSync(path.join(runtime, file), "utf8"),
      ts.ScriptTarget.Latest,
    );
    if (!handlers.has(file)) {
      visit(source);
      continue;
    }
    const pending = new Set(handlers.get(file));
    function find(node) {
      if (
        (ts.isFunctionDeclaration(node) ||
          (ts.isMethodDeclaration(node) && node.body) ||
          ts.isVariableDeclaration(node)) &&
        pending.delete(node.name?.text)
      )
        visit(node);
      else ts.forEachChild(node, find);
    }
    find(source);
    assert.equal(pending.size, 0, `Check living handlers in ${file}: ${[...pending]}`);
  }
  assert.equal(maps.size, 0, `Missing refusal maps: ${[...maps.keys()]}`);
  return { codes, uploads };
}

async function checkLivingPages(root) {
  await import("../packages/simulator/cli/typescript-hooks.mjs");
  const { guestTools } = await import("../apps/runtime/src/guest-tools/index.ts");
  const tools = guestTools.flatMap(({ names }) => names);
  const { GUEST_PATH } = await import("../apps/runtime/src/guest-shared.ts");
  const { MEDIA_OWNER_ROUTE } = await import("../apps/runtime/src/player-media-owner.ts");
  const { routes } = await import("../apps/runtime/src/routes/registered.ts");
  const { WORLD_MCP_OPERATION_TOOLS } = await import("../apps/runtime/src/world-mcp-operations.ts");
  const { WORLD_MCP_READ_TOOLS } = await import("../apps/runtime/src/world-mcp-reads.ts");
  const { livingRefusalCodes } = await import("../packages/client/src/living-refusals.ts");
  const pages = new Map();
  function page(file) {
    if (!pages.has(file)) {
      const tokens = marked.lexer(readFileSync(path.join(root, file), "utf8"));
      const links = [];
      marked.walkTokens(tokens, (token) => {
        if (token.type !== "link") return;
        const target = path.posix.normalize(token.href);
        assert(
          !/(?:^|\/)(?:private-games(?:\/|\.md)|private-game\.md|older-tools\.md)/u.test(target),
          `${file}: living play links to ${target}`,
        );
        links.push([token.text.replaceAll("`", ""), token.href]);
      });
      pages.set(file, { tokens, links });
    }
    return pages.get(file);
  }
  const protocol = (name) => page(`docs/protocols/${name}.md`);
  const connector = protocol("mcp");
  const play = tools.filter((name) => name.startsWith("play_")).sort();
  assert.deepEqual(
    connector.links.filter(([name]) => name.startsWith("play_")),
    play.map((name) => [name, `mcp/play/${name}.md`]),
    "List each play tool once in mcp.md, by name and page",
  );
  const inputs = new Map();
  for (const tool of guestTools)
    if (tool.names.some((name) => name.startsWith("play_")))
      tool.register({
        server: { registerTool: (name, { inputSchema }) => inputs.set(name, inputSchema) },
        shared: {},
        program: {},
      });
  for (const name of play) {
    const { tokens } = protocol(`mcp/play/${name}`);
    const code = [
      ...tokens
        .map((t) => t.raw)
        .join("")
        .matchAll(/`[^`]+`/gu),
    ].join(" ");
    const { properties = {} } = inputs
      .get(name)
      ["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    const unnamed = Object.keys(properties).filter(
      (field) => !new RegExp(`\\b${field}\\b`, "u").test(code),
    );
    assert.deepEqual(unnamed, [], `Name each field of ${name} on its page`);
    assert.equal(tokens[0].text, name, `Wrong title for ${name}`);
    assert(
      tokens.filter((t) => t.type === "paragraph").length > 1,
      `Missing instructions for ${name}`,
    );
  }
  const shared = sections(protocol("mcp/shared").tokens);
  for (const name of tools)
    if (!gameOnly.has(name) && !name.startsWith("play_"))
      assert(shared.get(name), `Missing shared.md instructions for ${name}`);
  const world = protocol("mcp/world-tools")
    .tokens.map((t) => t.raw)
    .join("");
  for (const name of [...WORLD_MCP_READ_TOOLS, ...WORLD_MCP_OPERATION_TOOLS])
    assert(world.includes("`" + name + "`"), `Missing world-tools.md entry for ${name}`);

  const http = sections(protocol("mcp/http").tokens);
  const calls = routes
    .filter((r) =>
      /^\/v1\/runtime\/(?:visitors|guests|private-worlds|media|commands)(?:\/|$)/u.test(r.path),
    )
    .map((r) => r.method + " " + r.path);
  // The guest issuer and pass exchange are dispatched outside the runtime route table.
  calls.push(
    "POST " + MEDIA_OWNER_ROUTE,
    "GET " + GUEST_PATH,
    "POST " + GUEST_PATH,
    "POST /v1/private-games/passes",
    "POST /v1/private-games/carry-on",
  );
  assert.deepEqual(
    [...http.keys()].sort(),
    calls.sort(),
    "Document each living method and route in http.md",
  );
  for (const call of calls) assert(http.get(call), `Missing http.md instructions for ${call}`);

  const ownerCalls = sections(protocol("private-worlds").tokens).get("The owner's calls");
  for (const { path: address } of routes)
    if (
      /^\/v1\/runtime\/(?:journal|causal-chain|why\/|runs\/|model-c|usage\/|world-mode|previews\/(?:point|fork|close)$)/u.test(
        address,
      )
    )
      assert(
        ownerCalls?.includes("`" + address.replace("/v1/runtime/", "") + "`"),
        `Missing owner call in private-worlds.md: ${address}`,
      );

  const service = serviceRefusals(root);
  const codes = new Set([...livingRefusalCodes, ...service.codes.keys()]);
  const known = new Set(livingRefusalCodes);
  const owned = new Map(
    [...ownerOnly].flatMap(([files, names]) => names.map((name) => [name, files.split(" ")])),
  );
  for (const [code, files] of owned) {
    assert(!known.has(code), `${code}: listed as owner-only and in livingRefusalCodes`);
    assert.deepEqual(
      [...(service.codes.get(code) ?? [])].sort(),
      files,
      `${code}: owner-only in other files than listed`,
    );
  }
  const unlisted = [...service.codes]
    .filter(([code]) => !known.has(code) && !owned.has(code))
    .map(([code, files]) => `${code} (${[...files].join(" ")})`);
  assert.deepEqual(unlisted.sort(), [], "Add each code a player can meet to livingRefusalCodes");
  let required = codes;
  for (const token of protocol("mcp/refusals").tokens) {
    if (token.type === "heading" && token.depth === 2)
      required = token.text === "Upload outcomes" ? service.uploads : codes;
    if (token.type !== "table") continue;
    for (const [code, meaning, action] of token.rows)
      if (meaning?.text.trim() && action?.text.trim())
        required.delete(code.text.replaceAll("`", ""));
  }
  const missing = [...codes, ...service.uploads].sort();
  assert.deepEqual(missing, [], "Missing refusal, meaning or recovery: " + missing.join(", "));

  for (const name of [
    "guest-talk",
    "notebook",
    "private-worlds",
    "visitor-anchors",
    "world-news",
    "player-media",
    "settings",
    "personal-details",
    "runs",
    "model-costs",
    "mcp/owner-events",
    "time-with-play",
    "gazette",
    "undo",
    "mcp/apps",
    "mcp/visitor-events",
    "mcp/token-authentication",
  ])
    protocol(name);
  const guest = sections(protocol("mcp/guest-play").tokens);
  assert.match(guest.get("Guest credentials"), /token.*play_start/su);
  assert.match(guest.get("Programs"), /Clockgrove-Program.*guest/su);
  function promises(source, label, href) {
    assert(
      source.links.some(([text, target]) => text === label && href === target),
      `Missing ${label} link to ${href}`,
    );
  }
  promises(connector, "follow the push stream", "mcp/visitor-events.md");
  promises(connector, "guest credentials", "mcp/guest-play.md#guest-credentials");
  promises(connector, "trusted programs", "mcp/guest-play.md#programs");
  promises(protocol("notebook"), "play_notebook", "mcp/play/play_notebook.md");
  promises(protocol("guest-talk"), "play_act", "mcp/play/play_act.md");
  promises(
    page("packages/kernel/docs/commons.md"),
    "MCP",
    "../../../docs/protocols/mcp/play/play_look.md#plot",
  );
  assert(protocol("mcp/visitor-events").tokens.some((t) => t.raw.includes("events/stream")));
  assert(protocol("mcp/play/play_notebook").tokens.some((t) => t.raw.includes("beforeAct")));
  assert.match(sections(protocol("mcp/play/play_look").tokens).get("Plot"), /plotId.*since/su);
}

if (import.meta.main) await checkLivingPages(path.resolve(import.meta.dirname, ".."));
