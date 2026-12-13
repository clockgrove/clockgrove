// One membership in-force rule (issue 1209): every function, procedure and row policy in
// db/schema/*.sql that reads `clockgrove.world_memberships` applies
// `clockgrove.membership_in_force(<alias>)` to each reference, or the reference is in ALLOWED with its
// reason. The check reads PostgreSQL's own parse trees (`libpg-query`, issue 1213), so comments and
// string contents never count as code. A reference is a range over the table, or a string constant
// naming it (dynamic SQL); its alias is the range's alias, else the table name (a policy's own table,
// a bare FROM, a string). Each alias needs as many plain qualified applications as it has
// references. Any other call form can admit bans and is allowed only at the sites in BANS. The check
// fails closed: a file PostgreSQL cannot parse, a body that mentions the table and cannot be parsed,
// a mention it cannot classify, and any statement that mentions the table but is neither a reader
// nor one of NAMED all fail. `pnpm check` runs this through scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadModule, parsePlPgSQLSync, parseSync } from "libpg-query";

await loadModule();

const RULE = "clockgrove.membership_in_force";
const TABLE = "world_memberships";
const MENTION = /world_memberships/iu;
// Statements that name the table without reading rows: its definition, constraints, keys, indexes,
// triggers, privileges and comments. A trigger's function is checked where it is defined.
const NAMED = new Set([
  "CreateStmt",
  "AlterTableStmt",
  "IndexStmt",
  "CreateTrigStmt",
  "GrantStmt",
  "CommentStmt",
]);
// Fields that hold a type name without its node wrapper: a type may name the table, and reads no rows.
const TYPED = new Set(["typeName", "argType", "returnType", "ofType"]);
// PL/pgSQL expression parse modes (PostgreSQL's RawParseMode): a statement, an expression, or an
// assignment whose target precedes `:=`.
const STATEMENT = 0;
const EXPRESSION = 2;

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

// The only sites that may call the rule in another form than `(alias)`, which can admit bans.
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

const names = (list) => (list ?? []).map((item) => item.String?.sval);
const single = (node) => {
  const fields = node?.ColumnRef?.fields;
  return fields?.length === 1 && fields[0].String ? fields[0].String.sval : undefined;
};

/**
 * Walks a SQL parse tree into `reads` (alias per reference), `calls` (each call of the rule: its
 * alias, and whether it is the plain qualified form) and `unread` (mentions of the table it cannot
 * classify). Column references and type names may name the table: they read no rows.
 */
function walk(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, found);
    return;
  }
  if (node === null || typeof node !== "object") {
    if (typeof node === "string" && MENTION.test(node)) found.unread.push(node);
    return;
  }
  if (node.ColumnRef || node.TypeName) return;
  // A field typed as a range (`relation`, a policy's `table`) holds it without its node wrapper.
  const range = node.RangeVar ?? (typeof node.relname === "string" ? node : undefined);
  if (range) {
    if (range.relname === TABLE && [undefined, "clockgrove"].includes(range.schemaname))
      found.reads.push(range.alias?.aliasname ?? TABLE);
    else if (MENTION.test(range.relname)) found.unread.push(range.relname);
    return;
  }
  if (node.A_Const) {
    if (MENTION.test(node.A_Const.sval?.sval ?? "")) found.reads.push(TABLE);
    return;
  }
  const call = node.FuncCall;
  if (call && names(call.funcname).at(-1) === "membership_in_force") {
    const alias = single(call.args?.[0]);
    const plain = call.args?.length === 1 && alias !== undefined;
    found.calls.push({
      alias: alias ?? "?",
      plain,
      applied: plain && names(call.funcname).join(".") === RULE,
    });
    walk(call.args, found);
    return;
  }
  for (const [key, value] of Object.entries(node)) if (!TYPED.has(key)) walk(value, found);
}

/** The reads, calls and unread mentions of one SQL text, parsed as `mode`. */
function walkSql(sql, found, mode = STATEMENT) {
  if (mode === STATEMENT) return walk(parseSync(sql).stmts, found);
  if (mode === EXPRESSION) return walk(parseSync(`SELECT ${sql}`).stmts, found);
  const target = sql.match(/^\s*[\w$."]+(?:\s*\[[^\]]*\])*\s*:?=/u);
  if (!target) throw new Error(`unreadable assignment: ${sql}`);
  return walk(parseSync(`SELECT ${sql.slice(target[0].length)}`).stmts, found);
}

/** Every SQL text inside a PL/pgSQL parse tree; any other string that names the table is unread. */
function walkPlpgsql(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) walkPlpgsql(item, found);
    return;
  }
  if (node === null || typeof node !== "object") {
    if (typeof node === "string" && MENTION.test(node)) found.unread.push(node);
    return;
  }
  if (node.PLpgSQL_expr)
    return walkSql(node.PLpgSQL_expr.query, found, node.PLpgSQL_expr.parseMode);
  if (node.PLpgSQL_type) return;
  for (const value of Object.values(node)) walkPlpgsql(value, found);
}

/** True when `tree` holds `committed_at <= pg_catalog.statement_timestamp()`. */
function requiresCommitted(tree) {
  if (Array.isArray(tree)) return tree.some(requiresCommitted);
  if (tree === null || typeof tree !== "object") return false;
  const expression = tree.A_Expr;
  if (
    names(expression?.name).join() === "<=" &&
    names(expression.lexpr?.ColumnRef?.fields).at(-1) === "committed_at" &&
    names(expression.rexpr?.FuncCall?.funcname).join(".") === "pg_catalog.statement_timestamp"
  )
    return true;
  return Object.values(tree).some(requiresCommitted);
}

/** One problem per membership read the check cannot prove applies the rule, or cannot read. */
export function membershipProblems(files, allowed = ALLOWED, bans = BANS) {
  const problems = [];
  const used = new Set();
  let definitions = 0;
  for (const [file, sql] of files) {
    let statements;
    try {
      statements = parseSync(sql).stmts;
    } catch (error) {
      problems.push(`${file}: PostgreSQL's parser refuses the file: ${error.message}`);
      continue;
    }
    const bytes = Buffer.from(sql);
    for (const { stmt, stmt_location: start = 0, stmt_len: length } of statements) {
      const text = bytes.subarray(start, length ? start + length : undefined).toString();
      const lead = text.match(/^(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)*/u)[0];
      const line =
        bytes.subarray(0, start).toString().split("\n").length + lead.split("\n").length - 1;
      const at = `${file}:${line}`;
      const kind = Object.keys(stmt)[0];
      const node = stmt[kind];
      const reader =
        kind === "CreatePolicyStmt" ||
        (kind === "CreateFunctionStmt" && names(node.funcname).join(".") !== RULE);
      if (!reader) {
        if (kind === "CreateFunctionStmt") {
          definitions += 1;
          if (!node.sql_body)
            problems.push(
              `${at}: ${RULE} must have a SQL-standard body (RETURN …), parsed once where it is defined`,
            );
          else if (!requiresCommitted(node.sql_body))
            problems.push(
              `${at}: ${RULE} no longer requires committed_at <= statement_timestamp()`,
            );
        } else if (!NAMED.has(kind) && MENTION.test(JSON.stringify(node)))
          problems.push(
            `${at}: the check cannot read this ${kind}, which mentions world_memberships; write the read as CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ${text.slice(lead.length).replace(/\s+/gu, " ").slice(0, 60)}…`,
          );
        continue;
      }
      const found = { reads: [], calls: [], unread: [] };
      let name;
      try {
        if (kind === "CreatePolicyStmt") {
          const table = node.table;
          name = `${node.policy_name} ON ${table.schemaname ? `${table.schemaname}.` : ""}${table.relname}`;
          walk([table, node.qual ?? [], node.with_check ?? []], found);
        } else {
          name = names(node.funcname).join(".");
          const option = (key) => node.options?.find((item) => item.DefElem?.defname === key);
          const language = option("language")?.DefElem.arg.String.sval ?? "sql";
          const body = names(option("as")?.DefElem.arg.List.items).join("\n");
          walk([node.parameters ?? [], node.sql_body ?? []], found);
          if (MENTION.test(body)) {
            if (language === "sql") walkSql(body, found);
            else if (language === "plpgsql") walkPlpgsql(parsePlPgSQLSync(`${text};`), found);
            else found.unread.push(`a ${language} body`);
          }
        }
      } catch (error) {
        problems.push(
          `${at}: ${name}: the check cannot parse a body that mentions world_memberships: ${error.message}`,
        );
        continue;
      }
      for (const mention of new Set(found.unread))
        problems.push(
          `${at}: ${name} mentions world_memberships where the check cannot read it: ${mention.slice(0, 60)}`,
        );
      const references = new Map();
      for (const alias of found.reads) references.set(alias, (references.get(alias) ?? 0) + 1);
      const applied = new Map();
      for (const call of found.calls) {
        if (call.plain) {
          if (call.applied) applied.set(call.alias, (applied.get(call.alias) ?? 0) + 1);
          continue;
        }
        const key = `${name}:${call.alias}`;
        if (bans.has(key)) {
          used.add(key);
          applied.set(call.alias, (applied.get(call.alias) ?? 0) + 1);
        } else
          problems.push(
            `${at}: ${name} applies ${RULE}(${call.alias}, …), which can admit bans, outside the sites listed for it`,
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
  const reads = (name, body, language = "sql") =>
    `CREATE FUNCTION clockgrove.${name}() RETURNS boolean LANGUAGE ${language} AS $$ ${body} $$;`;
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
      "plpgsql",
    ),
    reads("k", "SELECT EXISTS (SELECT FROM clockgrove.world_memberships y)"),
    reads(
      "b",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships b WHERE clockgrove.membership_in_force(b, true))",
    ),
    "CREATE POLICY r ON clockgrove.world_memberships USING (clockgrove.membership_in_force(world_memberships, true));",
    "CREATE PROCEDURE clockgrove.pr() LANGUAGE sql AS $$ DELETE FROM clockgrove.world_memberships $$;",
    'CREATE FUNCTION "clockgrove"."q"() RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS (SELECT FROM clockgrove.world_memberships) $$;',
    'CREATE POLICY "u" ON clockgrove.world_memberships USING (true);',
    "ALTER POLICY r ON clockgrove.world_memberships USING (true);",
    "CREATE VIEW clockgrove.v AS SELECT * FROM clockgrove.world_memberships;",
    "CREATE FUNCTION clockgrove.a() RETURNS boolean LANGUAGE sql BEGIN ATOMIC SELECT true; SELECT EXISTS (SELECT FROM clockgrove.world_memberships z); END;",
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
    reads(
      "d",
      "BEGIN EXECUTE 'DELETE FROM clockgrove.world_memberships'; RETURN true; END",
      "plpgsql",
    ),
    reads(
      "e",
      "BEGIN RETURN EXISTS (SELECT FROM clockgrove.world_memberships e WHERE); END",
      "plpgsql",
    ),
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
      `a.sql:10: clockgrove.pr reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      `a.sql:11: clockgrove.q reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      `a.sql:12: u ON clockgrove.world_memberships reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      ...[
        [13, "AlterPolicyStmt"],
        [14, "ViewStmt"],
      ].map(
        ([line, kind]) =>
          `a.sql:${line}: the check cannot read this ${kind}, which mentions world_memberships; write the read as CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ${fixture.split("\n")[line - 1].replace(/;$/u, "").slice(0, 60)}…`,
      ),
      `a.sql:15: clockgrove.a reads world_memberships as z 1 time(s) but applies ${RULE}(z) 0`,
      `a.sql:17: clockgrove.s reads world_memberships as s 1 time(s) but applies ${RULE}(s) 0`,
      `a.sql:18: clockgrove.t reads world_memberships as t 1 time(s) but applies ${RULE}(t) 0`,
      `a.sql:19: clockgrove.n reads world_memberships as n 1 time(s) but applies ${RULE}(n) 0`,
      `a.sql:20: clockgrove.c applies ${RULE}(r, …), which can admit bans, outside the sites listed for it`,
      `a.sql:21: the check cannot read this CreateTableAsStmt, which mentions world_memberships; write the read as CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ${fixture.split("\n")[20].replace(/;$/u, "").slice(0, 60)}…`,
      `a.sql:22: clockgrove.d reads world_memberships as world_memberships 1 time(s) but applies ${RULE}(world_memberships) 0`,
      'a.sql:23: clockgrove.e: the check cannot parse a body that mentions world_memberships: syntax error at or near ")"',
      "stale membership allowlist entry: clockgrove.f",
    ],
    "membership in-force negative control",
  );
  assert.deepEqual(
    membershipProblems(
      [
        [
          "r.sql",
          `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships) RETURNS boolean LANGUAGE sql AS $$ SELECT m.revoked_at IS NULL $$;`,
        ],
        [
          "s.sql",
          `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships) RETURNS boolean LANGUAGE sql RETURN m.revoked_at IS NULL;`,
        ],
        ["x.sql", "CREATE FUNCTION clockgrove.x( SELECT FROM clockgrove.world_memberships;"],
      ],
      new Map(),
      new Map(),
    ),
    [
      `r.sql:1: ${RULE} must have a SQL-standard body (RETURN …), parsed once where it is defined`,
      `s.sql:1: ${RULE} no longer requires committed_at <= statement_timestamp()`,
      `x.sql: PostgreSQL's parser refuses the file: syntax error at or near "SELECT"`,
      `${RULE} is defined 2 times in db/schema; expected once`,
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
    `membership in force: PostgreSQL's parser read all ${files.length} schema files; every world_memberships read applies ${RULE} or is one of ${ALLOWED.size} allowed, with bans at ${BANS.size} sites`,
  );
}
