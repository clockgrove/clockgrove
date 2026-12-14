// One membership in-force rule (issue 1209): every function and row policy in db/schema/*.sql that
// reads `clockgrove.world_memberships` applies `clockgrove.membership_in_force(<alias>)` to each
// reference, or the reference is in ALLOWED with its reason. A reference is any mention of the table
// outside comments, except a `%ROWTYPE` declaration, the rule's own signature and its argument; its alias is the
// name after it, or the table name when none follows (a policy's own table, a bare FROM). Each alias
// needs as many applications as it has references. `pnpm check` runs this through
// scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const RULE = "clockgrove.membership_in_force";
const TABLE =
  /(?<!membership_in_force\(\s*)(?:\bclockgrove\s*\.\s*)?\bworld_memberships\b(?!\s*%\s*ROWTYPE)/giu;
const KEYWORDS = new Set(
  "where join on using left right inner full cross natural for with group order limit set values union and or to returning".split(
    " ",
  ),
);

// Reads that are not admission checks, keyed by function or policy, or `<name>:<alias>` for one
// reference. A stale entry fails.
export const ALLOWED = new Map([
  [
    "clockgrove.retire_physical_branch",
    "Branch retirement deletes the retired branch's own membership rows and names the table in its list of physical tables. It admits no one: only the world's registered system principal may call it.",
  ],
  [
    "clockgrove.physical_branch_member:local_member",
    "A refusal read: any revoked branch-local row withdraws the membership the branch inherits from the live timeline, whatever its commit time. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.runtime_private_spaces:local_member",
    "A refusal read, as in physical_branch_member: a revoked row on a timeline nearer the fork withdraws the private reach an ancestor's membership gives there. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.summary_observable_spaces",
    "Lists candidate spaces from the caller's membership rows. Every candidate is then admitted only by feed_cursor_owner and summary_event_observable, which apply the rule.",
  ],
]);

/** Statements of a SQL file, split on `;` outside comments, quotes and dollar quotes. */
export function statements(sql) {
  const found = [];
  let start = 0;
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      const end = sql.indexOf("\n", index);
      index = end < 0 ? sql.length : end;
    } else if (sql.startsWith("/*", index)) {
      const end = sql.indexOf("*/", index + 2);
      index = end < 0 ? sql.length : end + 2;
    } else if (sql[index] === "'") {
      index = sql.indexOf("'", index + 1) + 1 || sql.length;
    } else if (sql[index] === "$" && /^\$\w*\$/u.test(sql.slice(index))) {
      const tag = sql.slice(index).match(/^\$\w*\$/u)[0];
      const end = sql.indexOf(tag, index + tag.length);
      index = end < 0 ? sql.length : end + tag.length;
    } else if (sql[index] === ";") {
      found.push(sql.slice(start, index));
      start = index += 1;
    } else index += 1;
  }
  found.push(sql.slice(start));
  return found.map((text) => text.replace(/--[^\n]*/gu, "").replace(/\/\*[\s\S]*?\*\//gu, ""));
}

/** One problem per function or policy reference to world_memberships without the rule. */
export function membershipProblems(files, allowed = ALLOWED) {
  const problems = [];
  const used = new Set();
  let definitions = 0;
  for (const [file, sql] of files) {
    for (const text of statements(sql)) {
      const head = text.match(
        /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(FUNCTION)\s+([\w.]+)|(POLICY)\s+(\w+)\s+ON\s+([\w.]+))/iu,
      );
      if (!head) continue;
      const name = head[1] ? head[2] : `${head[4]} ON ${head[5]}`;
      if (name === RULE) {
        definitions += 1;
        if (!/committed_at\s*<=\s*pg_catalog\.statement_timestamp\(\)/u.test(text))
          problems.push(
            `${file}: ${RULE} no longer requires committed_at <= statement_timestamp()`,
          );
        continue;
      }
      const references = new Map();
      for (const match of text.matchAll(TABLE)) {
        const next = text.slice(match.index + match[0].length).match(/^\s+(?:AS\s+)?(\w+)/iu);
        const alias =
          next && !KEYWORDS.has(next[1].toLowerCase())
            ? next[1].toLowerCase()
            : "world_memberships";
        references.set(alias, (references.get(alias) ?? 0) + 1);
      }
      if (references.size === 0) continue;
      if (allowed.has(name)) {
        used.add(name);
        continue;
      }
      for (const [alias, count] of references) {
        if (allowed.has(`${name}:${alias}`)) {
          used.add(`${name}:${alias}`);
          continue;
        }
        const applied = [
          ...text.matchAll(new RegExp(`${RULE.replace(".", "\\.")}\\(\\s*${alias}\\s*[,)]`, "giu")),
        ].length;
        if (applied < count)
          problems.push(
            `${file}: ${name} reads world_memberships as ${alias} ${count} time(s) but applies ${RULE}(${alias}) ${applied}`,
          );
      }
    }
  }
  if (definitions !== 1)
    problems.push(`${RULE} is defined ${definitions} times in db/schema; expected once`);
  for (const key of allowed.keys())
    if (!used.has(key)) problems.push(`stale membership allowlist entry: ${key}`);
  return problems;
}

export async function checkMembershipInForce(root) {
  const rule = `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships) RETURNS boolean AS $$ SELECT m.committed_at <= pg_catalog.statement_timestamp() $$;`;
  // Negative control: a function without the rule, one applying it to another alias, a policy on the
  // table and a second unruled reference are refused; the applied rule, a %ROWTYPE, comments and an
  // allowed alias pass, and an unused allowlist entry is stale.
  assert.deepEqual(
    membershipProblems(
      [
        [
          "a.sql",
          [
            rule,
            "CREATE FUNCTION clockgrove.f() RETURNS boolean AS $$ SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE m.revoked_at IS NULL) $$;",
            "CREATE FUNCTION clockgrove.g() RETURNS boolean AS $$ SELECT EXISTS (SELECT FROM clockgrove.world_memberships AS m JOIN clockgrove.world_memberships o ON true WHERE clockgrove.membership_in_force(o)) $$;",
            "CREATE POLICY p ON clockgrove.world_memberships FOR SELECT USING (revoked_at IS NULL);",
            "CREATE FUNCTION clockgrove.h() RETURNS boolean AS $$ DECLARE r clockgrove.world_memberships%ROWTYPE; BEGIN SELECT * INTO r FROM clockgrove.world_memberships x WHERE clockgrove.membership_in_force(x, true); -- world_memberships\n RETURN EXISTS (SELECT FROM clockgrove.world_memberships x); END $$;",
            "CREATE FUNCTION clockgrove.k() RETURNS boolean AS $$ SELECT EXISTS (SELECT FROM clockgrove.world_memberships y) $$;",
          ].join("\n"),
        ],
      ],
      new Map([
        ["clockgrove.k:y", "fixture"],
        ["clockgrove.unused", "fixture"],
      ]),
    ),
    [
      `a.sql: clockgrove.f reads world_memberships as m 1 time(s) but applies ${RULE}(m) 0`,
      `a.sql: clockgrove.g reads world_memberships as m 1 time(s) but applies ${RULE}(m) 0`,
      `a.sql: p ON clockgrove.world_memberships reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      `a.sql: clockgrove.h reads world_memberships as x 2 time(s) but applies ${RULE}(x) 1`,
      "stale membership allowlist entry: clockgrove.unused",
    ],
    "membership in-force negative control",
  );
  const directory = path.join(root, "db/schema");
  const files = [];
  for (const name of (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort())
    files.push([`db/schema/${name}`, await readFile(path.join(directory, name), "utf8")]);
  const problems = membershipProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(
    `membership in force: every world_memberships read in ${files.length} schema files applies ${RULE} or is one of ${ALLOWED.size} allowed`,
  );
}
