/*
 * Whether one tool answer shows a player's goal reached. The function is self-contained: the
 * group playtest also writes its source into the stop hook Claude Code runs after each world call.
 */

/**
 * @typedef {{place:string, ids:string[], name:string|null}|{won:true}} Reach
 * ids: the place's pack id and its private handle (visitor-place-<index>); name: its name.
 */

/**
 * True when value shows the goal reached: a win (`outcome: "won"`, or the guest server's "You
 * have won." block), or the place, as a `place` object with one of its ids, or as a `look` with
 * its name (a private act answer gives the new look without an id). Strings that hold JSON, as a
 * tool result's text blocks do, are read too.
 * @param {Reach} reach
 * @param {unknown} value an answer, a tool result's content blocks or a hook's tool_response
 * @returns {boolean}
 */
export function reachedIn(reach, value) {
  let found = false;
  /** @param {unknown} item @param {string} key */
  const visit = (item, key) => {
    if (found) return;
    if (typeof item === "string") {
      const text = item.trim();
      if ("won" in reach && /^You have won\.$/u.test(text)) found = true;
      else if (text.startsWith("{") || text.startsWith("[")) {
        let parsed;
        try {
          parsed = JSON.parse(text.replace(/\s*You have won\.$/u, ""));
        } catch {
          return;
        }
        visit(parsed, key);
      }
      return;
    }
    if (!item || typeof item !== "object") return;
    const record = /** @type {Record<string, unknown>} */ (item);
    if ("won" in reach) {
      if (record.outcome === "won") found = true;
    } else if (key === "place" && reach.ids.includes(/** @type {string} */ (record.id))) {
      found = true;
    } else if (key === "look" && reach.name !== null && record.name === reach.name) {
      found = true;
    }
    for (const [k, v] of Array.isArray(item)
      ? item.map((entry, i) => [String(i), entry])
      : Object.entries(record))
      visit(v, k);
  };
  visit(value, "");
  return found;
}

/**
 * Source of a Claude Code PostToolUse hook that stops the session once an answer shows reach.
 * @param {Reach} reach
 */
export function stopHookSource(reach) {
  return [
    `const reach = ${JSON.stringify(reach)};`,
    `const reachedIn = ${reachedIn.toString()};`,
    'let input = "";',
    "for await (const chunk of process.stdin) input += chunk;",
    "let event = null;",
    "try { event = JSON.parse(input); } catch {}",
    "if (event && reachedIn(reach, event.tool_response))",
    '  process.stdout.write(JSON.stringify({ continue: false, stopReason: "The player reached its goal." }));',
    "",
  ].join("\n");
}
