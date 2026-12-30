import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { marked } from "marked";
import { checkFeatureLists } from "./check-feature-lists.mjs";

// A feature merge fixture runs checkFeatureLists alone with just the play directory.
// The repository rule checks the entire connector as well.
export async function checkFeatures(root) {
  await checkFeatureLists(root);
  await checkLivingPages(root);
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
  for (const name of play) {
    const { tokens } = protocol(`mcp/play/${name}`);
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

  const codes = new Set();
  for (const table of protocol("mcp/refusals").tokens.filter((t) => t.type === "table"))
    for (const [code, meaning, action] of table.rows)
      if (meaning?.text.trim() && action?.text.trim()) codes.add(code.text.replaceAll("`", ""));
  const missing = [
    ...livingRefusalCodes,
    "news-refused",
    "media_notice_changed",
    "untrusted-host",
    "request_too_large",
  ].filter((code) => !codes.has(code));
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
