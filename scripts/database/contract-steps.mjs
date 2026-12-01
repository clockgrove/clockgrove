import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

// Contract steps (docs/runbooks/database.md, "expand → backfill → verify → switch → contract"). A
// migration that deletes, truncates, drops or rewrites clockgrove data runs only when
// `contract-steps.json` beside it declares it: the exact bytes it was reviewed at (SHA-256, the
// checksum `clockgrove.schema_migrations` records), the statements that destroy data, the restore
// point the deploy needs first and the issue or pull request that approved its release. The check
// reports each destroying statement with the reason it destroys data.
//
// The check walks PostgreSQL's own parse tree (`libpg-query`, libpg_query built from the PostgreSQL 18
// parser), so it sees a statement however it is written. It reads the migration's statements; the
// body of each DO block; every string constant that parses as SQL (format placeholders filled in
// first) where its value may be executed (`within`), so SQL handed to EXECUTE is read, nested ones
// included, and an inserted value, default or predicate is not; every SQL or PL/pgSQL expression in
// a PL/pgSQL body; and the body of each function or procedure the migration calls by name, when this
// or an earlier migration created it (followed through the routines that body calls, by any
// expression or `CALL`). A constant that does not parse alone, a piece of SQL assembled at run time,
// counts when its tokens hold words that destroy data anywhere (`DELETE FROM`, `TRUNCATE`, an
// append-only `UPDATE`, `session_replication_role`) or begin a destroying DROP or ALTER, and a routine
// it names before `(` is followed. It does not read SQL split inside those words, or a trigger
// function, which runs on a later write and is reviewed as code. A dropped constraint counts when it
// is index-backed (a primary key, unique or exclusion constraint), as this or an earlier migration
// created it on that schema's table, followed through renames. A migration that does not parse
// cannot be verified and is refused.

export const CONTRACT_STEPS_FILE = "contract-steps.json";

/**
 * Append-only tables: the runtime may never update them (0006, 0012, 0013) and their rows are
 * canonical journal, authority or artifact records, so a migration that rewrites one is a contract
 * step. Event payloads evolve through upcasters, never rewrites (docs/runbooks/database.md).
 */
const APPEND_ONLY = new Set(["events", "authority_decisions", "artifact_references", "snapshots"]);

/** Unqualified names count too: a migration's `search_path` may put `clockgrove` first. */
const appendOnly = (relation) =>
  [undefined, "clockgrove"].includes(relation?.schemaname) && APPEND_ONLY.has(relation?.relname);

const stringOf = (constant) => constant?.A_Const?.sval?.sval;

/** Replica mode skips the triggers that keep journal tables immutable. */
const isSafeRole = (value) => ["default", "origin"].includes(String(value).toLowerCase());

const setsReplicaRole = (node) =>
  node?.name === "session_replication_role" &&
  !(
    node.kind === "VAR_SET_DEFAULT" ||
    node.kind === "VAR_RESET" ||
    (node.kind === "VAR_SET_VALUE" && isSafeRole(stringOf(node.args?.[0])))
  );

const REPLICA_ROLE = "session_replication_role other than origin skips the immutability triggers";

/** The index-backed constraint kinds: dropping one drops its index and the rule it enforced. */
const INDEX_BACKED = { CONSTR_PRIMARY: "pkey", CONSTR_UNIQUE: "key", CONSTR_EXCLUSION: "excl" };

/**
 * PostgreSQL's default suffixes for constraints without an index (`<table>_<column>_check`, `_fkey`,
 * `_not_null`). A dropped constraint no migration created counts as index-backed unless its name ends
 * with one of them, so the check fails closed.
 */
const PLAIN_SUFFIX = /_(?:check|fkey|not_null)$/u;

/**
 * Fills a format placeholder (`%I`, `%s`) in a string read as SQL, byte for byte: `ż` is two bytes
 * of an identifier no migration writes, so a name assembled at run time stays recognisable.
 */
const FILLER = "ż";
const RUN_TIME = /ż+z?/gu;

/** `name` as a reason shows it: a run-time part as `…`, the name said to be assembled at run time. */
const shown = (name) =>
  name.includes(FILLER) ? `${name.replace(RUN_TIME, "…")} (named at run time)` : name;

/**
 * Constraints are keyed by schema, table and name; an unqualified table (`search_path` decides its
 * schema) has the schema `*`, which a lookup in any schema also reads.
 */
const constraintKey = (relation, name) =>
  `${relation.schemaname ?? "*"}\u0000${relation.relname}\u0000${name}`.toLowerCase();

/** The entries of `constraints` that may describe constraint `name` of `relation`. */
function knownConstraints(relation, name, constraints) {
  const [schema, table, constraint] = constraintKey(relation, name).split("\u0000");
  return [...constraints].filter(([key]) => {
    const [s, t, c] = key.split("\u0000");
    return t === table && c === constraint && (schema === "*" || s === "*" || s === schema);
  });
}

/**
 * Whether the constraint `name` of table `relation` is a primary key, unique or exclusion
 * constraint: index-backed when any constraint it may be was created so, else by the suffix rule.
 */
function indexBacked(relation, name, constraints) {
  const known = knownConstraints(relation, name, constraints).map(([, backed]) => backed);
  if (known.length > 0) return known.includes(true);
  return !PLAIN_SUFFIX.test(name.toLowerCase());
}

/** Moves the constraints of table `relation` to schema `schemaname` and table `relname`. */
function moveConstraints(relation, schemaname, relname, constraints) {
  const table = relation.relname.toLowerCase();
  const schema = relation.schemaname?.toLowerCase();
  for (const [key, backed] of [...constraints]) {
    const [s, t, c] = key.split("\u0000");
    if (t !== table || (schema !== undefined && s !== "*" && s !== schema)) continue;
    constraints.delete(key);
    const target = { schemaname: schemaname ?? (s === "*" ? undefined : s), relname };
    constraints.set(constraintKey(target, c), backed);
  }
}

/**
 * Records in `constraints` each constraint `statement` (a CREATE TABLE, an ALTER TABLE or a RENAME)
 * creates or renames, by table and name: whether it is index-backed. An unnamed one is recorded by the
 * name PostgreSQL gives it, `<table>_pkey` or `<table>_<columns>_key` / `_excl`.
 */
function recordConstraints(key, statement, constraints) {
  const relation = statement.relation;
  const relname = relation?.relname;
  if (relname === undefined) return;
  if (key === "AlterObjectSchemaStmt") {
    if (statement.objectType === "OBJECT_TABLE")
      moveConstraints(relation, statement.newschema, relname, constraints);
    return;
  }
  if (key === "RenameStmt") {
    if (statement.renameType === "OBJECT_TABLE")
      moveConstraints(relation, undefined, statement.newname, constraints);
    if (statement.renameType !== "OBJECT_TABCONSTRAINT") return;
    const backed = indexBacked(relation, statement.subname, constraints);
    for (const [old] of knownConstraints(relation, statement.subname, constraints))
      constraints.delete(old);
    constraints.set(constraintKey(relation, statement.newname), backed);
    return;
  }
  const add = (constraint, column) => {
    const suffix = INDEX_BACKED[constraint.contype];
    const columns = column
      ? [column]
      : [
          ...(constraint.keys ?? []).map((key) => key.String?.sval),
          ...(constraint.exclusions ?? []).map((item) => item.List?.items?.[0]?.IndexElem?.name),
        ];
    const name =
      constraint.conname ??
      (suffix === "pkey" ? `${relname}_pkey` : suffix && [relname, ...columns, suffix].join("_"));
    if (name) constraints.set(constraintKey(relation, name), suffix !== undefined);
  };
  const column = (definition) => {
    for (const { Constraint } of definition.constraints ?? []) add(Constraint, definition.colname);
  };
  const elements =
    key === "CreateStmt"
      ? (statement.tableElts ?? [])
      : (statement.cmds ?? []).map(({ AlterTableCmd: command }) => command.def ?? {});
  for (const element of elements) {
    if (element.Constraint) add(element.Constraint);
    else if (element.ColumnDef) column(element.ColumnDef);
  }
}

/**
 * Node types that destroy data, by the parse-tree key; each returns why `node` does, else nothing.
 * `constraints` holds what earlier statements created (`recordConstraints`).
 */
const DESTROYS = {
  DeleteStmt: () => "DELETE removes rows",
  TruncateStmt: () => "TRUNCATE removes every row",
  DropdbStmt: () => "DROP DATABASE removes the database",
  DropOwnedStmt: () => "DROP OWNED drops every object the role owns",
  UpdateStmt: (node) => appendOnly(node.relation) && "UPDATE rewrites an append-only table",
  MergeStmt: (node) => {
    const actions = (node.mergeWhenClauses ?? []).map(({ MergeWhenClause: clause }) => clause);
    if (actions.some((clause) => clause.commandType === "CMD_DELETE"))
      return "MERGE … DELETE removes rows";
    if (actions.some((clause) => clause.commandType === "CMD_UPDATE") && appendOnly(node.relation))
      return "MERGE … UPDATE rewrites an append-only table";
  },
  InsertStmt: (node) =>
    node.onConflictClause?.action === "ONCONFLICT_UPDATE" &&
    appendOnly(node.relation) &&
    "INSERT … ON CONFLICT DO UPDATE rewrites an append-only table",
  DropStmt: (node) => {
    const what = {
      OBJECT_TABLE: "DROP TABLE removes a table and its rows",
      OBJECT_SCHEMA: "DROP SCHEMA removes a schema",
      OBJECT_MATVIEW: "DROP MATERIALIZED VIEW removes a materialized view and its rows",
      OBJECT_FOREIGN_TABLE: "DROP FOREIGN TABLE removes a foreign table",
      OBJECT_TYPE: "DROP TYPE removes a type",
    }[node.removeType];
    if (node.behavior === "DROP_CASCADE")
      return `${what ? `${what}; ` : ""}CASCADE drops every object that depends on it`;
    return what;
  },
  // A dropped column loses its data, a type change rewrites every row and a dropped primary key,
  // unique or exclusion constraint drops its index and the rule it enforced.
  AlterTableStmt: (node, constraints) => {
    const reasons = (node.cmds ?? []).map(({ AlterTableCmd: command }) => {
      if (command.subtype === "AT_DropColumn")
        return `DROP COLUMN removes ${shown(command.name)}'s data`;
      if (command.subtype === "AT_AlterColumnType")
        return `ALTER COLUMN ${shown(command.name)} TYPE rewrites every row`;
      if (
        command.subtype === "AT_DropConstraint" &&
        indexBacked(node.relation, command.name, constraints)
      )
        return `DROP CONSTRAINT ${shown(command.name)} ${
          command.name.includes(FILLER) ? "may drop" : "drops"
        } an index-backed constraint`;
    });
    return reasons.filter(Boolean).join("; ") || undefined;
  },
  VariableSetStmt: (node) => setsReplicaRole(node) && REPLICA_ROLE,
  // The tree holds the statement itself, not a wrapped node.
  AlterRoleSetStmt: (node) => setsReplicaRole(node.setstmt) && REPLICA_ROLE,
  AlterDatabaseSetStmt: (node) => setsReplicaRole(node.setstmt) && REPLICA_ROLE,
  AlterSystemStmt: (node) => setsReplicaRole(node.setstmt) && REPLICA_ROLE,
  FuncCall: (node) =>
    lastName(node.funcname) === "set_config" &&
    stringOf(node.args?.[0])?.toLowerCase() === "session_replication_role" &&
    !isSafeRole(stringOf(node.args?.[1])) &&
    REPLICA_ROLE,
};

// Loaded on first use, not at import: `scripts/bootstrap.mjs` reaches this module through
// `lib.mjs` before `pnpm install` has put `libpg-query` in node_modules.
let loaded;
let pg;

const lastName = (names) => names?.at(-1)?.String?.sval?.toLowerCase();

/**
 * The statements of `sql` that destroy data, each `{ statement, reason }`: the statement whitespace
 * collapsed, in order, then those of each routine it calls, as `<routine>(): <statement>`, and why it
 * destroys data (reasons of a statement found more than once joined by `; `). `routines` holds the
 * routines earlier migrations created, by lower-case name without schema, and `constraints` whether
 * each constraint they created is index-backed, by table and name; this migration's are added to
 * them. Throws when `sql` does not parse.
 */
export async function destructiveFindings(sql, routines = new Map(), constraints = new Map()) {
  loaded ??= import("libpg-query").then(async (module) => {
    await module.loadModule();
    pg = module;
  });
  await loaded;
  const ctx = { found: [], called: new Set(), created: [], strict: true, constraints };
  analyzeSql(sql, ctx);
  const known = [...routines.values(), ...ctx.created];
  for (const created of ctx.created) routines.set(created.key, created);
  const reasons = new Map();
  for (const { statement, reason } of reach(ctx, known, new Set()))
    reasons.set(statement, [...new Set([...(reasons.get(statement) ?? []), reason])]);
  return [...reasons].map(([statement, why]) => ({ statement, reason: why.join("; ") }));
}

/** The statements of `destructiveFindings`, without their reasons. */
export async function destructiveStatements(sql, routines, constraints) {
  return (await destructiveFindings(sql, routines, constraints)).map(({ statement }) => statement);
}

/** What `ctx` found, then what each of `routines` that it calls destroys. */
function reach(ctx, routines, visiting) {
  const found = [...ctx.found];
  for (const routine of routines) {
    if (visiting.has(routine) || !ctx.called.has(routine.key)) continue;
    visiting.add(routine);
    for (const { statement, reason } of reach(bodyOf(routine, ctx.constraints), routines, visiting))
      found.push({ statement: `${routine.name}(): ${statement}`, reason });
    visiting.delete(routine);
  }
  return found;
}

function bodyOf(routine, constraints) {
  const ctx = { found: [], called: new Set(), created: [], strict: true, constraints };
  if (routine.language === "plpgsql") analyzePlpgsql(routine.text, ctx);
  else if (routine.language === "sql" && routine.body !== undefined) analyzeSql(routine.body, ctx);
  if (routine.sqlBody) visit(routine.sqlBody, routine.text, ctx);
  return ctx;
}

/**
 * Parses `sql` and visits its statements. `original` is the text that was parsed from, same byte for
 * byte in length, which statements are reported from; `whole` reports every statement as that text.
 * A text that does not parse throws when `ctx.strict`, else it is not SQL and returns false.
 */
function analyzeSql(sql, ctx, original = sql, whole = undefined) {
  let tree;
  try {
    tree = pg.parseSync(sql);
  } catch (error) {
    if (ctx.strict) throw error;
    return false;
  }
  const bytes = Buffer.from(original);
  for (const { stmt, stmt_location: start = 0, stmt_len: length } of tree.stmts ?? []) {
    const end = length ? start + length : bytes.length;
    visit(stmt, whole ?? bytes.subarray(start, end).toString(), ctx);
  }
  return true;
}

/**
 * `statement` without comments, each string literal and dollar-quoted string blanked to `''` (its
 * `E`, `B`, `X`, `N` or `U&` prefix kept), whitespace collapsed and without its trailing `;`.
 */
function readable(statement) {
  const bytes = Buffer.from(statement);
  let text = "";
  let at = 0;
  for (const token of pg.scanSync(statement).tokens ?? []) {
    const source = bytes.subarray(token.start, token.end).toString();
    const literal = /^(?:[EeBbXxNn]|[Uu]&)?'/u.exec(source);
    let replacement;
    if (token.tokenName.endsWith("COMMENT")) replacement = " ";
    else if (literal || /^U?[SBX]CONST$/u.test(token.tokenName))
      replacement = `${literal?.[0].slice(0, -1) ?? ""}''`;
    else continue;
    text += `${bytes.subarray(at, token.start)}${replacement}`;
    at = token.end;
  }
  text += bytes.subarray(at);
  return text.replace(/\s+/gu, " ").trim().replace(/;$/u, "").trim();
}

/** Records what the parse-tree `node`, part of the statement whose source is `text`, destroys, calls or creates. */
function visit(node, text, ctx) {
  if (Array.isArray(node)) {
    for (const child of node) visit(child, text, ctx);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    const reason = DESTROYS[key]?.(value, ctx.constraints);
    if (reason) ctx.found.push({ statement: readable(text), reason });
    if (["CreateStmt", "AlterTableStmt", "RenameStmt", "AlterObjectSchemaStmt"].includes(key))
      recordConstraints(key, value, ctx.constraints);
    if (key === "FuncCall") ctx.called.add(lastName(value.funcname));
    // `CALL` holds its call directly, not under a `FuncCall` key.
    else if (key === "CallStmt") ctx.called.add(lastName(value.funccall?.funcname));
    else if (key === "A_Const" && ctx.executable && typeof value.sval?.sval === "string")
      analyzeString(value.sval.sval, { ...ctx, strict: false, executable: false, inserted: false });
    else if (key === "DoStmt") analyzePlpgsql(text, ctx);
    else if (key === "CreateFunctionStmt") ctx.created.push(createdRoutine(value, text));
    if (key !== "sqlBody") visit(value, text, within(key, ctx));
  }
}

/**
 * The context the children of parse-tree key `key` are visited in. A string constant is read as SQL
 * only where its value may be executed: a function or procedure argument (`EXECUTE format(…)`,
 * `dblink_exec(…)`), a PL/pgSQL expression (`EXECUTE '…' || t`, `q := '…'`) or a select list (`SELECT
 * '…' INTO q`). An inserted value, a default, a CHECK or policy predicate or a comparison operand is
 * data, however it reads.
 */
function within(key, ctx) {
  if (key === "FuncCall" || key === "CallStmt") return { ...ctx, executable: true };
  if (key === "InsertStmt") return { ...ctx, executable: false, inserted: true };
  if (key === "targetList" && !ctx.inserted) return { ...ctx, executable: true };
  return ctx;
}

function createdRoutine(node, text) {
  const options = Object.fromEntries(
    node.options.map(({ DefElem: option }) => [option.defname, option.arg]),
  );
  return {
    name: node.funcname.map((part) => part.String.sval).join("."),
    key: lastName(node.funcname),
    language: options.language?.String?.sval?.toLowerCase(),
    body: options.as?.List?.items?.[0]?.String?.sval,
    sqlBody: node.sqlBody,
    text,
  };
}

/** A string constant that parses as SQL, once format placeholders hold a place, length for length. */
function analyzeString(value, ctx) {
  const sql = value.replace(/%%|%(?:\d+\$)?[-\d]*[IsL]/gu, (placeholder) => {
    if (placeholder === "%%") return "% ";
    return placeholder.endsWith("L")
      ? "$1".padEnd(placeholder.length)
      : `${FILLER.repeat(Math.floor(placeholder.length / 2))}${"z".repeat(placeholder.length % 2)}`;
  });
  if (analyzeSql(sql, ctx, value)) return;
  const reason = destroyingFragment(value, ctx);
  if (reason) ctx.found.push({ statement: `${value.replace(/\s+/gu, " ").trim()} …`, reason });
}

const APPEND_ONLY_NAME = `(?:clockgrove \\. )?(?:${[...APPEND_ONLY].join("|")})\\b`;

/**
 * A piece of SQL assembled at run time (`'DELETE FROM clockgrove.' || t`) does not parse alone. Its
 * tokens count when they hold, anywhere, words that destroy data wherever they stand (in a CTE, after
 * EXPLAIN or another statement), or begin one of its statements as a destroying DROP or ALTER does.
 */
const DESTROYING_ANYWHERE = [
  [/\bDELETE FROM\b/u, "DELETE removes rows"],
  // Not a trigger event or a privilege: `BEFORE TRUNCATE ON`, `UPDATE OR TRUNCATE OR …`.
  [/\bTRUNCATE\b(?! (?:ON|OR)\b)/u, "TRUNCATE removes every row"],
  [/\bMERGE\b.*\bDELETE\b/u, "MERGE … DELETE removes rows"],
  [
    new RegExp(`\\bUPDATE (?:ONLY )?${APPEND_ONLY_NAME}`, "u"),
    "UPDATE rewrites an append-only table",
  ],
  [
    new RegExp(`\\bINSERT INTO ${APPEND_ONLY_NAME}.*\\bON CONFLICT\\b.*\\bDO UPDATE\\b`, "u"),
    "INSERT … ON CONFLICT DO UPDATE rewrites an append-only table",
  ],
  [
    /(?<!\bRESET )\bsession_replication_role\b(?! (?:=|TO) '?(?:DEFAULT|default|origin)'?(?: |$))/u,
    REPLICA_ROLE,
  ],
];
const DESTROYING_STATEMENT = [
  [
    /^DROP (?:TABLE|SCHEMA|DATABASE|OWNED|MATERIALIZED VIEW|FOREIGN TABLE|TYPE|COLUMN)\b/u,
    "DROP removes the object and its data",
  ],
  [/^DROP\b.*\bCASCADE\b/u, "CASCADE drops every object that depends on it"],
  [
    /^ALTER TABLE\b.*\bDROP (?!(?:CONSTRAINT|DEFAULT|NOT|EXPRESSION|IDENTITY)\b)/u,
    "DROP COLUMN removes a column's data",
  ],
  // A constraint named with a default suffix of one without an index stays; any other may be
  // index-backed, its name assembled at run time.
  [
    /^(?:ALTER TABLE\b.*\b)?DROP CONSTRAINT\b(?: IF EXISTS\b)?(?! \S+_(?:check|fkey|not_null)(?: |$))/u,
    "DROP CONSTRAINT may drop an index-backed constraint",
  ],
  [
    /^(?:ALTER TABLE\b.*\b)?ALTER (?:COLUMN )?(?!TYPE\b)\S+ (?:SET DATA )?TYPE\b/u,
    "ALTER COLUMN … TYPE rewrites every row",
  ],
];

/**
 * Why the tokens of `value`, a string that does not parse as SQL, destroy data, prefixed "SQL
 * assembled at run time: ", else undefined. Records in `ctx` each name its tokens call (`f (`), unless
 * FUNCTION, PROCEDURE or ROUTINE names it, so a routine reached from a piece is followed too.
 */
function destroyingFragment(value, ctx) {
  let tokens;
  try {
    tokens = pg.scanSync(value).tokens ?? [];
  } catch {
    return undefined;
  }
  const bytes = Buffer.from(value);
  const words = tokens
    .filter((token) => !token.tokenName.endsWith("COMMENT"))
    .map((token) => {
      const word = bytes.subarray(token.start, token.end).toString();
      return token.keywordKind ? word.toUpperCase() : word.toLowerCase();
    });
  for (const [index, word] of words.entries())
    if (
      words[index + 1] === "(" &&
      /^[A-Za-z_]|^"/u.test(word) &&
      !["FUNCTION", "PROCEDURE", "ROUTINE"].includes(words[index - 1])
    )
      ctx.called.add(word.replace(/^"|"$/gu, "").toLowerCase());
  const text = words.join(" ");
  const statements = text
    .split(/ ; /u)
    .map((statement) => statement.replace(/^(?:(?:BEGIN|THEN|ELSE|LOOP|,) )+/u, "").trim());
  const reason =
    DESTROYING_ANYWHERE.find(([pattern]) => pattern.test(text))?.[1] ??
    DESTROYING_STATEMENT.find(([pattern]) => statements.some((each) => pattern.test(each)))?.[1];
  return reason && `SQL assembled at run time: ${reason}`;
}

/** The SQL and expressions of a PL/pgSQL body: a DO statement or a CREATE FUNCTION or PROCEDURE. */
function analyzePlpgsql(statement, ctx) {
  let tree;
  try {
    tree = pg.parsePlPgSQLSync(statement);
  } catch (error) {
    if (ctx.strict) throw error;
    return;
  }
  visitPlpgsql(tree, ctx);
}

function visitPlpgsql(node, ctx) {
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(Array.isArray(node) ? node : node)) {
    if (key !== "PLpgSQL_expr") {
      visitPlpgsql(value, ctx);
      continue;
    }
    const query =
      value.parseMode === 3 ? value.query.slice(value.query.indexOf(":=") + 2) : value.query;
    // A SQL statement (parse mode 0) reads its constants as the migration's own statements do; an
    // expression's value may be handed to EXECUTE, so its constants are read as SQL.
    const expression = { ...ctx, executable: value.parseMode > 0, inserted: false };
    if (!analyzeSql(query, { ...expression, strict: false }))
      analyzeSql(`SELECT ${query}`, expression, `SELECT ${query}`, query);
  }
}

/**
 * Refuses, before anything is applied, any of `names` in `directory` that destroys data without a
 * matching declaration, and any declaration that names no such migration or another set of bytes.
 * Migrations are read in name order, so a call reaches a routine an earlier one created.
 */
export async function assertContractSteps(directory, names) {
  const declared = await readFile(path.join(directory, CONTRACT_STEPS_FILE), "utf8").then(
    JSON.parse,
    (error) => {
      if (error.code === "ENOENT") return {};
      throw error;
    },
  );
  const problems = [];
  const routines = new Map();
  const constraints = new Map();
  for (const name of [...names].sort()) {
    const sql = await readFile(path.join(directory, name), "utf8");
    let destroys;
    try {
      destroys = await destructiveFindings(sql, routines, constraints);
    } catch (error) {
      problems.push(`${name} cannot be parsed, so it cannot be verified: ${error.message}`);
      continue;
    }
    const step = declared[name];
    if (destroys.length === 0 && step === undefined) continue;
    if (step === undefined) {
      problems.push(
        `${name} is an undeclared contract step: ${destroys
          .map(({ statement, reason }) => `${statement} (${reason})`)
          .join("; ")}`,
      );
      continue;
    }
    const sha256 = createHash("sha256").update(sql).digest("hex");
    if (step.sha256 !== sha256) problems.push(`${name} differs from its declared bytes`);
    const statements = destroys.map(({ statement }) => statement);
    if (JSON.stringify(step.destroys) !== JSON.stringify(statements))
      problems.push(`${name} destroys ${JSON.stringify(statements)}, not its declared statements`);
    if (typeof step.restorePoint !== "string" || step.restorePoint.trim() === "")
      problems.push(`${name} declares no restore point`);
    if (typeof step.releaseApproval !== "string" || !/^#\d+$/u.test(step.releaseApproval))
      problems.push(`${name} declares no release approval (#<issue or pull request>)`);
  }
  for (const name of Object.keys(declared))
    if (!names.includes(name)) problems.push(`${CONTRACT_STEPS_FILE} declares unknown ${name}`);
  if (problems.length > 0) throw new Error(`contract-step check failed:\n${problems.join("\n")}`);
}
