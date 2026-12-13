// One membership in-force rule (issue 1209): every function and row policy in db/schema/*.sql that
// reads `clockgrove.world_memberships` applies `clockgrove.membership_in_force(<alias>)` to each
// reference, or the reference is in ALLOWED with its reason. A reference is any mention of the table
// outside comments, strings included (dynamic SQL), except a `%ROWTYPE` declaration, the rule's own
// signature and its argument; its alias is the name after it, or the table name when none follows (a
// policy's own table, a bare FROM). Each alias needs as many applications, in code and not in a
// string, as it has references. Any other call form can admit bans and is allowed only in BANS.
// Any other statement that mentions the table fails unless it is one of NAMED, which read no rows:
// the check refuses what it cannot read (issue 1213). `pnpm check` runs this through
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
const READER =
  /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION\s+((?:\w+\.)?\w+)\s*\(|POLICY\s+(\w+)\s+ON\s+((?:\w+\.)?\w+)\s)/iu;
// Statements that name the table without reading it: its definition, constraints, keys, indexes,
// triggers, privileges and comments; not CREATE TABLE … AS (COPY), which reads. A trigger's
// function is checked where it is defined.
const NAMED =
  /^\s*(?:CREATE\s+TABLE|ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|CREATE\s+(?:CONSTRAINT\s+)?TRIGGER|GRANT|REVOKE|COMMENT\s+ON)\s/iu;
const CALL = /(\bclockgrove\s*\.\s*)?\bmembership_in_force\s*\(\s*(\w+)?\s*(\))?/giu;
const COPY = /^\s*CREATE\s+TABLE\b[\s\S]*\bAS\s*\(?\s*(?:SELECT|WITH|VALUES|TABLE|EXECUTE)\b/iu;
const IDENTIFIER = /[\p{L}\p{N}_$]/u;
const DOLLAR = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;

// Membership references the rule does not cover, by `<function or policy>:<alias>`. A stale entry fails.
export const ALLOWED = new Map([
  [
    "clockgrove.retire_physical_branch:world_memberships",
    "Branch retirement deletes the retired branch's own membership rows and names the table in its list of physical tables. It admits no one: only the world's registered system principal may call it.",
  ],
  [
    "clockgrove.physical_branch_member:local_member",
    "A refusal read: any revoked branch-local row withdraws the membership the branch inherits from the live timeline, whatever its commit time. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.summary_observable_spaces:m",
    "Lists candidate spaces from the caller's membership rows. Every candidate is then admitted only by feed_cursor_owner and summary_event_observable, which apply the rule.",
  ],
]);

// The only sites that may apply the rule with a second argument, which admits banned memberships.
export const BANS = new Map([
  [
    "scoped_authority_read ON clockgrove.world_memberships:world_memberships",
    "The world reader's row policy returns a banned membership so the reader can answer 'banned'; the reader returns no roles or grants for it.",
  ],
  [
    "clockgrove.physical_membership_scope_is_addressable:m",
    "Addresses the scope of the row the world reader has already admitted through scoped_authority_read, banned rows included, so a banned principal is told 'banned'.",
  ],
]);

function quoteEnd(text, start, quote, backslashes) {
  let at = start + 1;
  while (at < text.length) {
    if (backslashes && text[at] === "\\") at += 2;
    else if (text[at] !== quote) at += 1;
    else if (text[at + 1] === quote) at += 2;
    else return at + 1;
  }
  return text.length;
}

/**
 * Statements of a SQL file, split on `;` outside comments, quoted names, strings and dollar quotes.
 * Each has its first line, `code` (comments removed, nested ones included; strings kept) and `bare`
 * (also every string blanked). A dollar quote after AS or DO is a body, read as code; any other is a
 * string, as is a single-quoted body.
 */
export function statements(sql) {
  const found = [];
  let current = { line: 1, code: "", bare: "" };
  const emit = (code, bare = code) => {
    current.code += code;
    current.bare += bare;
  };
  const lines = (text) => text.match(/\n/gu)?.length ?? 0;
  const push = () => {
    const line = current.line;
    found.push({ ...current, line: line + lines(current.code.match(/^\s*/u)[0]) });
    current = { line: line + lines(current.code), code: "", bare: "" };
  };
  const lex = (text, body) => {
    let index = 0;
    while (index < text.length) {
      const char = text[index];
      if (text.startsWith("--", index)) {
        const end = text.indexOf("\n", index);
        index = end < 0 ? text.length : end;
        emit(" ");
      } else if (text.startsWith("/*", index)) {
        const start = index;
        let depth = 0;
        do {
          if (text.startsWith("/*", index)) depth += 1;
          else if (text.startsWith("*/", index)) depth -= 1;
          else index -= 1;
          index += 2;
        } while (depth > 0 && index < text.length);
        // Its line breaks stay, so a statement's line is its source line.
        emit(` ${"\n".repeat(text.slice(start, index).split("\n").length - 1)}`);
      } else if (char === '"' || char === "'") {
        const backslashes =
          char === "'" &&
          /[Ee]/u.test(text[index - 1] ?? "") &&
          !IDENTIFIER.test(text[index - 2] ?? "");
        const end = quoteEnd(text, index, char, backslashes);
        emit(text.slice(index, end), char === '"' ? text.slice(index, end) : "''");
        index = end;
      } else if (char === "$" && !IDENTIFIER.test(text[index - 1] ?? "")) {
        DOLLAR.lastIndex = index;
        const tag = DOLLAR.exec(text)?.[0];
        if (!tag) {
          emit(char);
          index += 1;
          continue;
        }
        const close = text.indexOf(tag, index + tag.length);
        const end = close < 0 ? text.length : close + tag.length;
        if (!body && /\b(?:AS|DO)\s*$/iu.test(current.bare)) {
          emit(tag);
          lex(text.slice(index + tag.length, close < 0 ? text.length : close), true);
          emit(tag);
        } else emit(text.slice(index, end), "''");
        index = end;
      } else if (char === ";" && !body) {
        push();
        index += 1;
      } else {
        emit(char);
        index += 1;
      }
    }
  };
  lex(sql, false);
  push();
  return found;
}

/** One problem per membership read the check cannot prove applies the rule, or cannot read. */
export function membershipProblems(files, allowed = ALLOWED, bans = BANS) {
  const problems = [];
  const used = new Set();
  let definitions = 0;
  for (const [file, sql] of files) {
    // The function whose BEGIN ATOMIC body the `;` split has cut into the statements that follow.
    let atomic;
    for (const { line, code, bare } of statements(sql)) {
      const at = `${file}:${line}`;
      const mentions = code.search(TABLE) >= 0;
      const head = bare.match(READER);
      if (atomic && !head) {
        if (mentions && !atomic.reported) {
          problems.push(
            `${atomic.at}: ${atomic.name} has a BEGIN ATOMIC body that reads world_memberships; the check cannot read it, so write the body as RETURN … or dollar-quoted`,
          );
          atomic.reported = true;
        }
        if (/^\s*END\s*$/iu.test(bare)) atomic = undefined;
        continue;
      }
      atomic = undefined;
      if (!head) {
        if (mentions && !(NAMED.test(bare) && !COPY.test(bare)))
          problems.push(
            `${at}: the check cannot read this statement, which mentions world_memberships; write the read as CREATE FUNCTION or CREATE POLICY with an unquoted name: ${bare.trim().replace(/\s+/gu, " ").slice(0, 60)}…`,
          );
        continue;
      }
      const name = head[1] ?? `${head[2]} ON ${head[3]}`;
      if (/\bBEGIN\s+ATOMIC\b/iu.test(bare) && !/\bEND\s*$/iu.test(bare)) {
        atomic = { at, name, reported: false };
        if (mentions) {
          problems.push(
            `${at}: ${name} has a BEGIN ATOMIC body that reads world_memberships; the check cannot read it, so write the body as RETURN … or dollar-quoted`,
          );
          atomic.reported = true;
        }
        continue;
      }
      if (name === RULE) {
        definitions += 1;
        if (!/committed_at\s*<=\s*pg_catalog\.statement_timestamp\(\)/u.test(bare))
          problems.push(`${at}: ${RULE} no longer requires committed_at <= statement_timestamp()`);
        if (!/\bRETURN\b/iu.test(bare) || /\$/u.test(bare))
          problems.push(
            `${at}: ${RULE} must have a SQL-standard body (RETURN …), parsed once where it is defined`,
          );
        continue;
      }
      const references = new Map();
      for (const match of code.matchAll(TABLE)) {
        const next = code.slice(match.index + match[0].length).match(/^\s+(?:AS\s+)?(\w+)/iu);
        const alias =
          next && !KEYWORDS.has(next[1].toLowerCase())
            ? next[1].toLowerCase()
            : "world_memberships";
        references.set(alias, (references.get(alias) ?? 0) + 1);
      }
      // Every call of the rule: the plain qualified form applies it to an alias; any other form (a
      // second argument, a named or computed one) can admit bans and is refused outside BANS.
      const applied = new Map();
      for (const call of bare.matchAll(CALL)) {
        const alias = call[2]?.toLowerCase() ?? "?";
        if (call[2] && call[3]) {
          if (call[1]) applied.set(alias, (applied.get(alias) ?? 0) + 1);
          continue;
        }
        const key = `${name}:${alias}`;
        if (bans.has(key)) {
          used.add(key);
          applied.set(alias, (applied.get(alias) ?? 0) + 1);
        } else
          problems.push(
            `${at}: ${name} applies ${RULE}(${alias}, …), which can admit bans, outside the sites listed for it`,
          );
      }
      for (const [alias, count] of references) {
        if (allowed.has(`${name}:${alias}`)) {
          used.add(`${name}:${alias}`);
          continue;
        }
        if ((applied.get(alias) ?? 0) < count)
          problems.push(
            `${at}: ${name} reads world_memberships as ${alias} ${count} time(s) but applies ${RULE}(${alias}) ${applied.get(alias) ?? 0}`,
          );
      }
    }
  }
  if (definitions !== 1)
    problems.push(`${RULE} is defined ${definitions} times in db/schema; expected once`);
  for (const key of [...allowed.keys(), ...bans.keys()])
    if (!used.has(key)) problems.push(`stale membership allowlist entry: ${key}`);
  return problems;
}

export async function checkMembershipInForce(root) {
  const rule = `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean LANGUAGE sql RETURN m.committed_at <= pg_catalog.statement_timestamp();`;
  const reads = (name, body) =>
    `CREATE FUNCTION clockgrove.${name}() RETURNS boolean AS $$ ${body} $$;`;
  // Negative control, one statement a line: each shape below is refused, with its line; the applied
  // rule, a %ROWTYPE, comments, an allowed alias, bans at a listed site and a statement that only
  // names the table pass; a whole-function allowlist entry exempts nothing and is stale.
  const fixture = [
    rule,
    reads(
      "f",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE m.revoked_at IS NULL)",
    ),
    reads(
      "g",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships AS m JOIN clockgrove.world_memberships o ON true WHERE clockgrove.membership_in_force(o))",
    ),
    "CREATE POLICY p ON clockgrove.world_memberships FOR SELECT USING (revoked_at IS NULL);",
    reads(
      "h",
      "DECLARE r clockgrove.world_memberships%ROWTYPE; BEGIN SELECT * INTO r FROM clockgrove.world_memberships x WHERE clockgrove.membership_in_force(x); -- world_memberships\n RETURN EXISTS (SELECT FROM clockgrove.world_memberships x); END",
    ),
    reads("k", "SELECT EXISTS (SELECT FROM clockgrove.world_memberships y)"),
    reads(
      "b",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships b WHERE clockgrove.membership_in_force(b, true))",
    ),
    "CREATE POLICY r ON clockgrove.world_memberships USING (clockgrove.membership_in_force(world_memberships, true));",
    "CREATE PROCEDURE clockgrove.pr() AS $$ DELETE FROM clockgrove.world_memberships $$;",
    'CREATE FUNCTION "clockgrove"."q"() RETURNS boolean AS $$ SELECT EXISTS (SELECT FROM clockgrove.world_memberships) $$;',
    'CREATE POLICY "u" ON clockgrove.world_memberships USING (true);',
    "ALTER POLICY r ON clockgrove.world_memberships USING (true);",
    "CREATE VIEW clockgrove.v AS SELECT * FROM clockgrove.world_memberships;",
    "CREATE FUNCTION clockgrove.a() RETURNS boolean LANGUAGE sql BEGIN ATOMIC SELECT true; SELECT EXISTS (SELECT FROM clockgrove.world_memberships z WHERE clockgrove.membership_in_force(z)); END;",
    "GRANT SELECT ON clockgrove.world_memberships TO clockgrove_world_reader;",
    reads("s", "SELECT '--' = '' OR EXISTS (SELECT FROM clockgrove.world_memberships s)"),
    reads(
      "t",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships t WHERE 'clockgrove.membership_in_force(t)' <> '')",
    ),
    reads(
      "n",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships n /* /* */ WHERE clockgrove.membership_in_force(n) */)",
    ),
    reads(
      "c",
      "SELECT clockgrove.membership_in_force(r, with_bans => true) FROM unnest(ARRAY[]::clockgrove.world_memberships[]) r",
    ),
    "CREATE TABLE clockgrove.copy AS SELECT * FROM clockgrove.world_memberships;",
  ].join("\n");
  assert.deepEqual(
    membershipProblems(
      [["a.sql", fixture]],
      new Map([
        ["clockgrove.k:y", "fixture"],
        ["clockgrove.f", "fixture"],
      ]),
      new Map([["r ON clockgrove.world_memberships:world_memberships", "fixture"]]),
    ),
    [
      `a.sql:2: clockgrove.f reads world_memberships as m 1 time(s) but applies ${RULE}(m) 0`,
      `a.sql:3: clockgrove.g reads world_memberships as m 1 time(s) but applies ${RULE}(m) 0`,
      `a.sql:4: p ON clockgrove.world_memberships reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      `a.sql:5: clockgrove.h reads world_memberships as x 2 time(s) but applies ${RULE}(x) 1`,
      `a.sql:8: clockgrove.b applies ${RULE}(b, …), which can admit bans, outside the sites listed for it`,
      `a.sql:8: clockgrove.b reads world_memberships as b 1 time(s) but applies ${RULE}(b) 0`,
      ...[10, 11, 12, 13, 14].map(
        (line) =>
          `a.sql:${line}: the check cannot read this statement, which mentions world_memberships; write the read as CREATE FUNCTION or CREATE POLICY with an unquoted name: ${fixture.split("\n")[line - 1].replace(/;$/u, "").slice(0, 60)}…`,
      ),
      "a.sql:15: clockgrove.a has a BEGIN ATOMIC body that reads world_memberships; the check cannot read it, so write the body as RETURN … or dollar-quoted",
      `a.sql:17: clockgrove.s reads world_memberships as s 1 time(s) but applies ${RULE}(s) 0`,
      `a.sql:18: clockgrove.t reads world_memberships as t 1 time(s) but applies ${RULE}(t) 0`,
      `a.sql:19: clockgrove.n reads world_memberships as n 1 time(s) but applies ${RULE}(n) 0`,
      `a.sql:20: clockgrove.c applies ${RULE}(r, …), which can admit bans, outside the sites listed for it`,
      `a.sql:20: clockgrove.c reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      `a.sql:21: the check cannot read this statement, which mentions world_memberships; write the read as CREATE FUNCTION or CREATE POLICY with an unquoted name: ${fixture.split("\n")[20].slice(0, 60)}…`,
      "stale membership allowlist entry: clockgrove.f",
    ],
    "membership in-force negative control",
  );
  assert.deepEqual(
    membershipProblems(
      [
        [
          "r.sql",
          `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships) RETURNS boolean AS $$ SELECT m.revoked_at IS NULL $$;`,
        ],
      ],
      new Map(),
      new Map(),
    ),
    [
      `r.sql:1: ${RULE} no longer requires committed_at <= statement_timestamp()`,
      `r.sql:1: ${RULE} must have a SQL-standard body (RETURN …), parsed once where it is defined`,
    ],
    "membership in-force rule control",
  );
  const directory = path.join(root, "db/schema");
  const files = [];
  for (const name of (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort())
    files.push([`db/schema/${name}`, await readFile(path.join(directory, name), "utf8")]);
  const problems = membershipProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(
    `membership in force: every world_memberships read in ${files.length} schema files applies ${RULE} or is one of ${ALLOWED.size} allowed, with bans at ${BANS.size} sites`,
  );
}
