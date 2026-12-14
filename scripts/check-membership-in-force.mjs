// One membership in-force rule (issue 1209): every function, procedure and row policy in
// db/schema/*.sql that reads `clockgrove.world_memberships` applies
// `clockgrove.membership_in_force(<alias>)` to each read, or the read is the one ALLOWED entry for its
// function and alias. The check reads PostgreSQL's own parse trees (`libpg-query`, issue 1213), so
// comments and string contents never count as code. A read is a range over the table; its alias is
// the range's alias, else the table name (a policy's own table, a bare FROM). Each alias needs as many
// applications, `clockgrove.membership_in_force(<alias>)`, as it has reads, within the same function
// body or policy expression. Any other call form can admit bans and is allowed only at a BANS site,
// still schema-qualified. Allowlist and bans entries name a function by its signature. The check
// fails closed (issue 1253's review): a file or body PostgreSQL cannot parse (bar the UNPARSED
// entries), a body in another language, dynamic SQL from a non-constant string, a table dump
// (`table_to_xml` and its kin), a string naming the table outside a regclass cast, ALTER POLICY, and
// any statement that mentions the table but is neither a reader nor a definition that cannot expose
// its rows, all fail. `pnpm check` runs this through
// scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadModule, parsePlPgSQLSync, parseSync, scanSync } from "libpg-query";

await loadModule();

const RULE = "clockgrove.membership_in_force";
const TABLE = "world_memberships";
const MENTION = /world_memberships/iu;
// ALTER TABLE subcommands that cannot expose the table's rows. Any other subcommand of a statement
// that names the table fails: INHERIT, ATTACH PARTITION, DISABLE or NO FORCE ROW LEVEL SECURITY.
const TABLE_CHANGES = new Set([
  "AT_AddColumn",
  "AT_ColumnDefault",
  "AT_SetNotNull",
  "AT_DropNotNull",
  "AT_AlterColumnType",
  "AT_SetStatistics",
  "AT_AddConstraint",
  "AT_ValidateConstraint",
  "AT_DropConstraint",
  "AT_AddIndex",
  "AT_AddIndexConstraint",
  "AT_ReplicaIdentity",
  "AT_ChangeOwner",
  "AT_EnableRowSecurity",
  "AT_ForceRowSecurity",
]);
// Fields that hold a type name without its node wrapper: a type may name the table, and reads no rows.
const TYPED = new Set(["typeName", "argType", "returnType", "ofType"]);
// Functions that run a query given as text, like PL/pgSQL's EXECUTE, and functions that read whole
// tables they are given by name, never as a range.
const QUERY_TEXT = new Set(["query_to_xml", "query_to_xmlschema", "query_to_xml_and_xmlschema"]);
const TABLE_DUMP = /^(?:table|schema|database)_to_xml/u;
// PL/pgSQL expression parse modes (PostgreSQL's RawParseMode): a statement, an expression, or an
// assignment `target := value`.
const STATEMENT = 0;
const EXPRESSION = 2;

// The one read of a function the rule does not cover, by `<signature>:<alias>`: the entry must match
// exactly one read. A stale entry fails.
export const ALLOWED = new Map([
  [
    "clockgrove.retire_physical_branch(text,text,text):world_memberships",
    "Branch retirement deletes the retired branch's own membership rows. It admits no one: only the world's registered system principal may call it.",
  ],
  [
    "clockgrove.physical_branch_member(text,text,text,text,text):local_member",
    "A refusal read: any revoked branch-local row withdraws the membership the branch inherits from the live timeline, whatever its commit time. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.runtime_private_spaces():local_member",
    "A refusal read, as in physical_branch_member: a revoked row on a timeline nearer the fork withdraws the private reach an ancestor's membership gives there. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.summary_observable_spaces(text,text,text):m",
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
    "clockgrove.physical_membership_scope_is_addressable(bool):m",
    "Addresses the scope of the row the world reader has already admitted through scoped_authority_read, banned rows included, so a banned principal is told 'banned'.",
  ],
]);

// PL/pgSQL bodies libpg_query cannot compile, by signature. Such a body must not name the table, use
// a Unicode-escaped name or run a query string; an entry whose body parses is stale.
export const UNPARSED = new Map([
  [
    "clockgrove.write_cognitive_embedding(jsonb)",
    "libpg_query cannot resolve the field of a %ROWTYPE variable (`e.source_event_id`) without the catalog.",
  ],
]);

const names = (list) => (list ?? []).map((item) => item.String?.sval);
const single = (node) => {
  const fields = node?.ColumnRef?.fields;
  return fields?.length === 1 && fields[0].String ? fields[0].String.sval : undefined;
};
const typeName = (type) => {
  const parts = names(type.names);
  const name = parts.length > 1 && parts[0] === "pg_catalog" ? parts.slice(1) : parts;
  return name.join(".") + "[]".repeat(type.arrayBounds?.length ?? 0);
};
const constant = (node) => node?.A_Const?.sval?.sval;
const scope = () => ({ reads: [], calls: [], unread: [] });

/** A function's signature: its name and input argument types, as PostgreSQL's parser names them. */
function signature(node) {
  const inputs = (node.parameters ?? [])
    .map((parameter) => parameter.FunctionParameter)
    .filter(({ mode }) => !["FUNC_PARAM_OUT", "FUNC_PARAM_TABLE"].includes(mode));
  return `${names(node.funcname).join(".")}(${inputs.map(({ argType }) => typeName(argType)).join(",")})`;
}

/**
 * Walks a SQL parse tree into `reads` (alias per range over the table), `calls` (each call of the
 * rule) and `unread` (what the check cannot read: a string naming the table, dynamic SQL, a table
 * dump). Column references, type names and regclass constants may name the table: they read no
 * rows.
 */
function walk(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, found);
    return;
  }
  if (node === null || typeof node !== "object") {
    if (typeof node === "string" && MENTION.test(node)) found.unread.push(`the name ${node}`);
    return;
  }
  if (node.ColumnRef || node.TypeName) return;
  // A field typed as a range (`relation`, a policy's `table`) holds it without its node wrapper.
  const range = node.RangeVar ?? (typeof node.relname === "string" ? node : undefined);
  if (range) {
    if (range.relname === TABLE && [undefined, "clockgrove"].includes(range.schemaname))
      found.reads.push(range.alias?.aliasname ?? TABLE);
    else if (MENTION.test(range.relname))
      found.unread.push(`the range ${range.schemaname ?? ""}.${range.relname}`);
    return;
  }
  // A regclass constant names a table to act on as a whole; it reads no rows by itself.
  const cast = node.TypeCast;
  if (cast && names(cast.typeName?.names).at(-1) === "regclass") {
    const items = cast.arg?.A_ArrayExpr?.elements ?? [cast.arg];
    walk(
      items.filter((item) => constant(item) === undefined),
      found,
    );
    return;
  }
  if (constant(node) !== undefined) {
    if (MENTION.test(constant(node)))
      found.unread.push(`a string naming the table: ${constant(node)}`);
    return;
  }
  const call = node.FuncCall;
  const callee = names(call?.funcname);
  if (callee.at(-1) === "membership_in_force") {
    const alias = single(call.args?.[0]);
    found.calls.push({
      alias: alias ?? "?",
      plain: call.args?.length === 1 && alias !== undefined,
      qualified: callee.join(".") === RULE,
    });
    walk(call.args, found);
    return;
  }
  if (TABLE_DUMP.test(callee.at(-1) ?? "")) {
    found.unread.push(`${callee.at(-1)}(…), which reads tables by name`);
    return;
  }
  if (QUERY_TEXT.has(callee.at(-1))) {
    dynamic(call.args?.[0], found);
    walk(call.args?.slice(1), found);
    return;
  }
  for (const [key, value] of Object.entries(node)) if (!TYPED.has(key)) walk(value, found);
}

/** Dynamic SQL: a single string constant is parsed and read; anything else cannot be read. */
function dynamic(expression, found) {
  const text = constant(expression);
  if (text === undefined) found.unread.push("dynamic SQL from a non-constant query string");
  else walk(parseSync(text).stmts, found);
}

/** The reads, calls and unread mentions of one PL/pgSQL SQL text, parsed as `mode`. */
function walkSql(sql, found, mode = STATEMENT) {
  if (mode === STATEMENT) return walk(parseSync(sql).stmts, found);
  if (mode === EXPRESSION) return walk(parseSync(`SELECT ${sql}`).stmts, found);
  // An assignment: the target (with any subscripts) and the value are both read, as expressions.
  const bytes = Buffer.from(sql);
  let depth = 0;
  const split = scanSync(sql).tokens.find((token) => {
    if (["(", "["].includes(token.text)) depth += 1;
    else if ([")", "]"].includes(token.text)) depth -= 1;
    return depth === 0 && [":=", "="].includes(token.text);
  });
  if (!split) throw new Error(`unreadable assignment: ${sql}`);
  walk(parseSync(`SELECT ${bytes.subarray(0, split.start).toString()}`).stmts, found);
  walk(parseSync(`SELECT ${bytes.subarray(split.end).toString()}`).stmts, found);
}

/** Every SQL text inside a PL/pgSQL parse tree; any other string that names the table is unread. */
function walkPlpgsql(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) walkPlpgsql(item, found);
    return;
  }
  if (node === null || typeof node !== "object") {
    if (typeof node === "string" && MENTION.test(node)) found.unread.push(`the text ${node}`);
    return;
  }
  if (node.PLpgSQL_expr)
    return walkSql(node.PLpgSQL_expr.query, found, node.PLpgSQL_expr.parseMode);
  if (node.PLpgSQL_type) return;
  // EXECUTE, FOR … IN EXECUTE, OPEN … FOR EXECUTE and RETURN QUERY EXECUTE run a query string.
  const run =
    node.PLpgSQL_stmt_dynexecute ??
    node.PLpgSQL_stmt_dynfors ??
    node.PLpgSQL_stmt_open ??
    node.PLpgSQL_stmt_return_query;
  const field = node.PLpgSQL_stmt_dynexecute || node.PLpgSQL_stmt_dynfors ? "query" : "dynquery";
  if (run?.[field]) {
    const select = parseSync(`SELECT ${run[field].PLpgSQL_expr.query}`).stmts[0].stmt.SelectStmt;
    dynamic(select.targetList.length === 1 ? select.targetList[0].ResTarget.val : undefined, found);
    for (const [key, value] of Object.entries(run)) if (key !== field) walkPlpgsql(value, found);
    return;
  }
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

/** Why a statement that names the table but reads through no function or policy is refused, if it is. */
function definitionProblem(kind, node) {
  const ours = (range) =>
    range?.relname === TABLE && [undefined, "clockgrove"].includes(range.schemaname);
  if (kind === "AlterTableStmt") {
    const refused = node.cmds
      .map(({ AlterTableCmd: change }) => change.subtype)
      .filter((subtype) => !TABLE_CHANGES.has(subtype));
    return refused.length ? `ALTER TABLE ${refused.join(", ")} can expose its rows` : undefined;
  }
  if (kind === "CreateStmt") {
    if (node.inhRelations?.length || node.partbound || (ours(node.relation) && node.partspec))
      return "an inherited, partitioned or partition table can expose its rows";
    return undefined;
  }
  if (kind === "CreateTrigStmt")
    return node.transitionRels?.length ? "a transition table exposes its rows" : undefined;
  if (kind === "GrantStmt")
    return node.is_grant &&
      node.objtype === "OBJECT_TABLE" &&
      node.grantees?.some(({ RoleSpec: role }) => role?.roletype === "ROLESPEC_PUBLIC")
      ? "a grant on a table to PUBLIC gives every role its rows the policies admit"
      : undefined;
  if (kind === "IndexStmt" || kind === "CommentStmt") return undefined;
  return `the check cannot read this ${kind}`;
}

/** One problem per membership read the check cannot prove applies the rule, or cannot read. */
export function membershipProblems(files, allowed = ALLOWED, bans = BANS, unparsed = UNPARSED) {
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
      if (kind === "CreateFunctionStmt" && names(node.funcname).join(".") === RULE) {
        definitions += 1;
        if (!node.sql_body)
          problems.push(
            `${at}: ${RULE} must have a SQL-standard body (RETURN …), parsed once where it is defined`,
          );
        else if (!requiresCommitted(node.sql_body))
          problems.push(`${at}: ${RULE} no longer requires committed_at <= statement_timestamp()`);
        continue;
      }
      if (kind !== "CreateFunctionStmt" && kind !== "CreatePolicyStmt") {
        // A policy is read where it is created; ALTER POLICY could loosen it without naming the table.
        const snippet = `${text.slice(lead.length).replace(/\s+/gu, " ").slice(0, 60)}…`;
        const problem = MENTION.test(JSON.stringify(node)) && definitionProblem(kind, node);
        if (kind === "AlterPolicyStmt")
          problems.push(
            `${at}: ALTER POLICY can loosen a policy the check has read; change the CREATE POLICY instead: ${snippet}`,
          );
        else if (problem)
          problems.push(
            `${at}: ${problem}; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ${snippet}`,
          );
        continue;
      }
      // Each scope is one function body or one policy expression; the rule applies within it.
      const scopes = [];
      let name;
      if (kind === "CreatePolicyStmt") {
        const table = node.table;
        name = `${node.policy_name} ON ${table.schemaname ? `${table.schemaname}.` : ""}${table.relname}`;
        const own = table.relname === TABLE && [undefined, "clockgrove"].includes(table.schemaname);
        if (own && !node.qual && node.cmd_name !== "insert")
          problems.push(
            `${at}: ${name} admits reads of world_memberships without a USING expression`,
          );
        for (const [label, expression] of [
          ["USING", node.qual],
          ["WITH CHECK", node.with_check],
        ]) {
          if (!expression) continue;
          const found = scope();
          if (own) found.reads.push(TABLE);
          walk(expression, found);
          scopes.push([`${name} (${label})`, found]);
        }
      } else {
        name = signature(node);
        const found = scope();
        const option = (key) => node.options?.find((item) => item.DefElem?.defname === key);
        const language = (option("language")?.DefElem.arg.String.sval ?? "sql").toLowerCase();
        const body = names(option("as")?.DefElem.arg.List.items).join("\n");
        walk([node.parameters ?? [], node.sql_body ?? []], found);
        try {
          if (option("as") && language === "sql") walk(parseSync(body).stmts, found);
          else if (option("as") && language === "plpgsql") {
            let tree;
            try {
              tree = parsePlPgSQLSync(`${text};`);
              // libpg_query compiles only a body whose language it recognises, and returns none else.
              if (
                tree.plpgsql_funcs?.length !== 1 ||
                !tree.plpgsql_funcs[0].PLpgSQL_function.action
              )
                throw new Error("PostgreSQL's PL/pgSQL parser returned no function body");
            } catch (error) {
              // An entry's body may not name the table, escape a name or run a query string.
              const opaque = scanSync(body).tokens.some(({ text: token }) =>
                /world_memberships|^U&|^execute$|^query_to_xml/iu.test(token),
              );
              if (!unparsed.has(name) || opaque || MENTION.test(body)) throw error;
              used.add(name);
            }
            if (tree) walkPlpgsql(tree, found);
          } else if (option("as")) found.unread.push(`a body in ${language}`);
        } catch (error) {
          problems.push(`${at}: ${name}: the check cannot parse its body: ${error.message}`);
          continue;
        }
        scopes.push([name, found]);
      }
      for (const [label, found] of scopes) {
        for (const mention of new Set(found.unread))
          problems.push(`${at}: ${label}: the check cannot read ${mention.slice(0, 80)}`);
        const references = new Map();
        for (const alias of found.reads) references.set(alias, (references.get(alias) ?? 0) + 1);
        const applied = new Map();
        for (const call of found.calls) {
          if (call.plain) {
            if (call.qualified) applied.set(call.alias, (applied.get(call.alias) ?? 0) + 1);
            continue;
          }
          const key = `${name}:${call.alias}`;
          if (call.qualified && bans.has(key)) {
            used.add(key);
            applied.set(call.alias, (applied.get(call.alias) ?? 0) + 1);
          } else
            problems.push(
              `${at}: ${label} calls ${call.qualified ? RULE : "an unqualified or other membership_in_force"}(${call.alias}, …), which can admit bans, outside the sites listed for it`,
            );
        }
        for (const [alias, count] of references) {
          const key = `${name}:${alias}`;
          let exempt = 0;
          // Only a function's read may be allowed: a policy decides reads of the whole table.
          if (kind === "CreateFunctionStmt" && allowed.has(key)) {
            used.add(key);
            exempt = 1;
            if (count !== 1)
              problems.push(
                `${at}: allowlist entry ${key} must match exactly one read; ${label} has ${count}`,
              );
          }
          if ((applied.get(alias) ?? 0) < count - exempt)
            problems.push(
              `${at}: ${label} reads world_memberships as ${alias} ${count - exempt} time(s) but applies ${RULE}(${alias}) ${applied.get(alias) ?? 0}`,
            );
        }
      }
    }
  }
  if (definitions !== 1)
    problems.push(`${RULE} is defined ${definitions} times in db/schema; expected once`);
  for (const key of [...allowed.keys(), ...bans.keys(), ...unparsed.keys()])
    if (!used.has(key)) problems.push(`stale membership allowlist entry (matches no read): ${key}`);
  return problems;
}
export async function checkMembershipInForce(root) {
  const rule = `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean LANGUAGE sql RETURN m.committed_at <= pg_catalog.statement_timestamp();`;
  const reads = (name, body, language = "sql", argument = "") =>
    `CREATE FUNCTION clockgrove.${name}(${argument}) RETURNS boolean LANGUAGE ${language} AS $$ ${body} $$;`;
  // Negative control, one statement a line: each shape below is refused, with its line; the applied
  // rule, a %ROWTYPE, comments, an allowed alias, bans at a listed site, a regclass constant and
  // statements that only name the table pass; a whole-function allowlist entry is stale. From line
  // 25 on are the shapes issue 1253's review found passing.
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
    reads(
      "sx",
      "SELECT 'clockgrove.world_memberships'::regclass IS NOT NULL AND schema_to_xml('clockgrove', true, false, '') IS NOT NULL",
    ),
    // Issue 1253's review: the bans form outside the schema, and at an overload of a listed site.
    reads(
      "bs",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE public.membership_in_force(m, true))",
      "sql",
      "p text",
    ),
    reads(
      "bs",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m, true))",
      "sql",
      "p int",
    ),
    // Policy expressions are each read on their own.
    "CREATE POLICY pa ON clockgrove.world_memberships FOR ALL USING (true) WITH CHECK (clockgrove.membership_in_force(world_memberships));",
    "CREATE POLICY po ON clockgrove.worlds FOR ALL USING (EXISTS (SELECT FROM clockgrove.world_memberships m)) WITH CHECK (EXISTS (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m)));",
    "ALTER POLICY q ON clockgrove.worlds USING (true);",
    "CREATE POLICY pol ON clockgrove.world_memberships USING (true);",
    "GRANT SELECT ON clockgrove.world_memberships TO PUBLIC;",
    // Table changes that expose the rows.
    "ALTER TABLE clockgrove.world_memberships INHERIT clockgrove.mparent;",
    "ALTER TABLE clockgrove.mp ATTACH PARTITION clockgrove.world_memberships DEFAULT;",
    "ALTER TABLE clockgrove.world_memberships DISABLE ROW LEVEL SECURITY;",
    "ALTER TABLE clockgrove.world_memberships NO FORCE ROW LEVEL SECURITY;",
    "CREATE TABLE clockgrove.mchild () INHERITS (clockgrove.world_memberships);",
    "CREATE TRIGGER tt AFTER UPDATE ON clockgrove.world_memberships REFERENCING NEW TABLE AS nt FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.tf();",
    // An allowlist entry covers exactly one read of one signature.
    reads(
      "al",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m) AND EXISTS (SELECT FROM clockgrove.world_memberships m)",
      "sql",
      "p text",
    ),
    reads("al", "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m)", "sql", "p int"),
    // Bodies are read whatever their text: a Unicode-escaped name, an unknown language spelling.
    reads("uni", 'SELECT EXISTS (SELECT FROM clockgrove.U&"world\\005fmemberships")'),
    reads(
      "unp",
      'BEGIN RETURN EXISTS (SELECT FROM clockgrove.U&"world\\005fmemberships"); END',
      "plpgsql",
    ),
    reads(
      "lu",
      "BEGIN RETURN EXISTS (SELECT FROM clockgrove.world_memberships m); END",
      "'PLPGSQL'",
    ),
    // Dynamic SQL: only a single string constant is read.
    reads(
      "ex",
      "BEGIN EXECUTE 'SELECT 1 FROM clockgrove.world_' || 'memberships'; RETURN true; END",
      "plpgsql",
    ),
    reads(
      "ef",
      "BEGIN EXECUTE format('SELECT 1 FROM %I.%I', 'clockgrove', 'world_memberships'); RETURN true; END",
      "plpgsql",
    ),
    reads(
      "ee",
      "BEGIN EXECUTE E'SELECT 1 FROM clockgrove.world\\x5fmemberships'; RETURN true; END",
      "plpgsql",
    ),
    reads(
      "qx",
      "SELECT query_to_xml('SELECT * FROM clockgrove.world_' || 'memberships', true, false, '') IS NOT NULL",
    ),
    // A body listed as one libpg_query cannot compile may still not run a query string.
    reads(
      "up",
      "DECLARE e clockgrove.worlds%ROWTYPE; BEGIN SELECT 1 INTO e.x; EXECUTE 'SELECT 1 FROM clockgrove.world_' || 'memberships'; RETURN true; END",
      "plpgsql",
    ),
    // A PL/pgSQL assignment's target is read too.
    reads(
      "as",
      "DECLARE a int[]; BEGIN a[(SELECT count(*) FROM clockgrove.world_memberships m)] := 1; RETURN true; END",
      "plpgsql",
    ),
  ].join("\n");
  assert.deepEqual(
    membershipProblems(
      [["a.sql", fixture]],
      new Map([
        ["clockgrove.k():y", "fixture"],
        ["clockgrove.f", "fixture"],
        ["clockgrove.al(text):m", "fixture"],
        ["pol ON clockgrove.world_memberships:world_memberships", "fixture"],
      ]),
      new Map([
        ["r ON clockgrove.world_memberships:world_memberships", "fixture"],
        ["clockgrove.bs(text):m", "fixture"],
      ]),
      new Map([["clockgrove.up()", "fixture"]]),
    ),
    [
      "a.sql:2: clockgrove.f() reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:3: clockgrove.g() reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:4: p ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:5: clockgrove.h() reads world_memberships as x 2 time(s) but applies clockgrove.membership_in_force(x) 1",
      "a.sql:8: clockgrove.b() calls clockgrove.membership_in_force(b, …), which can admit bans, outside the sites listed for it",
      "a.sql:8: clockgrove.b() reads world_memberships as b 1 time(s) but applies clockgrove.membership_in_force(b) 0",
      "a.sql:10: clockgrove.pr() reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:11: clockgrove.q() reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:12: u ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:13: ALTER POLICY can loosen a policy the check has read; change the CREATE POLICY instead: ALTER POLICY r ON clockgrove.world_memberships USING (true)…",
      "a.sql:14: the check cannot read this ViewStmt; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE VIEW clockgrove.v AS SELECT * FROM clockgrove.world_m…",
      "a.sql:15: clockgrove.a() reads world_memberships as z 1 time(s) but applies clockgrove.membership_in_force(z) 0",
      "a.sql:17: clockgrove.s() reads world_memberships as s 1 time(s) but applies clockgrove.membership_in_force(s) 0",
      "a.sql:18: clockgrove.t() reads world_memberships as t 1 time(s) but applies clockgrove.membership_in_force(t) 0",
      "a.sql:19: clockgrove.n() reads world_memberships as n 1 time(s) but applies clockgrove.membership_in_force(n) 0",
      "a.sql:20: clockgrove.c() calls clockgrove.membership_in_force(r, …), which can admit bans, outside the sites listed for it",
      "a.sql:21: the check cannot read this CreateTableAsStmt; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TABLE clockgrove.copy AS SELECT * FROM clockgrove.wor…",
      "a.sql:22: clockgrove.d() reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      'a.sql:23: clockgrove.e(): the check cannot parse its body: syntax error at or near ")"',
      "a.sql:24: clockgrove.sx(): the check cannot read schema_to_xml(…), which reads tables by name",
      "a.sql:25: clockgrove.bs(text) calls an unqualified or other membership_in_force(m, …), which can admit bans, outside the sites listed for it",
      "a.sql:25: clockgrove.bs(text) reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:26: clockgrove.bs(int4) calls clockgrove.membership_in_force(m, …), which can admit bans, outside the sites listed for it",
      "a.sql:26: clockgrove.bs(int4) reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:27: pa ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:28: po ON clockgrove.worlds (USING) reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:29: ALTER POLICY can loosen a policy the check has read; change the CREATE POLICY instead: ALTER POLICY q ON clockgrove.worlds USING (true)…",
      "a.sql:30: pol ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:31: a grant on a table to PUBLIC gives every role its rows the policies admit; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: GRANT SELECT ON clockgrove.world_memberships TO PUBLIC…",
      "a.sql:32: ALTER TABLE AT_AddInherit can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.world_memberships INHERIT clockgrove.…",
      "a.sql:33: ALTER TABLE AT_AttachPartition can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.mp ATTACH PARTITION clockgrove.world_…",
      "a.sql:34: ALTER TABLE AT_DisableRowSecurity can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.world_memberships DISABLE ROW LEVEL S…",
      "a.sql:35: ALTER TABLE AT_NoForceRowSecurity can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.world_memberships NO FORCE ROW LEVEL …",
      "a.sql:36: an inherited, partitioned or partition table can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TABLE clockgrove.mchild () INHERITS (clockgrove.world…",
      "a.sql:37: a transition table exposes its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TRIGGER tt AFTER UPDATE ON clockgrove.world_membershi…",
      "a.sql:38: allowlist entry clockgrove.al(text):m must match exactly one read; clockgrove.al(text) has 2",
      "a.sql:38: clockgrove.al(text) reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:39: clockgrove.al(int4) reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "a.sql:40: clockgrove.uni() reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:41: clockgrove.unp() reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:42: clockgrove.lu(): the check cannot parse its body: PostgreSQL's PL/pgSQL parser returned no function body",
      "a.sql:43: clockgrove.ex(): the check cannot read dynamic SQL from a non-constant query string",
      "a.sql:44: clockgrove.ef(): the check cannot read dynamic SQL from a non-constant query string",
      "a.sql:45: clockgrove.ee() reads world_memberships as world_memberships 1 time(s) but applies clockgrove.membership_in_force(world_memberships) 0",
      "a.sql:46: clockgrove.qx(): the check cannot read dynamic SQL from a non-constant query string",
      'a.sql:47: clockgrove.up(): the check cannot parse its body: "e.x" is not a known variable',
      "a.sql:48: clockgrove.as() reads world_memberships as m 1 time(s) but applies clockgrove.membership_in_force(m) 0",
      "stale membership allowlist entry (matches no read): clockgrove.f",
      "stale membership allowlist entry (matches no read): pol ON clockgrove.world_memberships:world_memberships",
      "stale membership allowlist entry (matches no read): clockgrove.bs(text):m",
      "stale membership allowlist entry (matches no read): clockgrove.up()",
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
