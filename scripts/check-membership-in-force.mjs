// One membership in-force rule (issue 1209): every function, procedure and row policy in
// db/schema/*.sql that reads `clockgrove.world_memberships` applies
// `clockgrove.membership_in_force(<alias>)` to each read, or the read is the one ALLOWED entry for its
// function and alias. The check reads PostgreSQL's own parse trees (`libpg-query`, issue 1213), so
// comments and string contents never count as code. A read is a range over the table; its alias is
// the range's alias, else the table name (a policy's own table, a bare FROM). Each read is filtered
// (issue 1262): `clockgrove.membership_in_force(<alias>)` is a top-level AND conjunct of that read's
// own WHERE, of a JOIN … ON that filters it, or of the policy's USING or WITH CHECK, and `<alias>` can
// name nothing else in scope there: no other FROM item, output column or PL/pgSQL variable. No
// column, view or function result may have the table's row type, so a table's columns never shadow
// the alias. The rule itself is defined once with its one signature, and no other statement may
// drop, move, rename or replace it. Each function and policy is defined once, so an entry exempts one
// read. Any other call form can admit bans and is allowed only at a BANS site,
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
// The rule's one signature: the row, and `with_bans` defaulting to false.
const RULE_SIGNATURE = `${RULE}(clockgrove.world_memberships,bool)`;
const RULE_NAME = /"membership_in_force"/u;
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
const scope = () => ({ reads: [], calls: [], unread: [], variables: new Set() });
const ours = (range) =>
  range?.relname === TABLE && [undefined, "clockgrove"].includes(range.schemaname);
// A type name that is the table's row type.
const rowType = (type) => {
  const parts = names(type?.names);
  return (
    parts.at(-1) === TABLE &&
    (parts.length === 1 || (parts.length === 2 && parts[0] === "clockgrove"))
  );
};
// Statements that are query levels: each has its own FROM namespace and WHERE.
const QUERIES = ["SelectStmt", "InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"];
// The fields of each node the scope proof reads, as libpg-query 18 (`@pgsql/types` 18.0.0) names them.
// A field outside these lists, such as one a new parser version adds or renames, fails closed.
const FIELDS = {
  SelectStmt:
    "distinctClause intoClause targetList fromClause whereClause groupClause groupDistinct havingClause windowClause valuesLists sortClause limitOffset limitCount limitOption lockingClause withClause op all larg rarg",
  InsertStmt: "relation cols selectStmt onConflictClause returningClause withClause override",
  UpdateStmt: "relation targetList whereClause fromClause returningClause withClause",
  DeleteStmt: "relation usingClause whereClause returningClause withClause",
  MergeStmt: "relation sourceRelation joinCondition mergeWhenClauses returningClause withClause",
  JoinExpr: "jointype isNatural larg rarg usingClause join_using_alias quals alias rtindex",
  ResTarget: "name indirection val location",
  RangeVar: "catalogname schemaname relname inh relpersistence alias location",
  RangeSubselect: "lateral subquery alias",
  RangeFunction: "lateral ordinality is_rowsfrom functions alias coldeflist",
  RangeTableFunc: "lateral docexpr rowexpr namespaces columns alias location",
  CommonTableExpr:
    "ctename aliascolnames ctematerialized ctequery location cterecursive cterefcount ctecolnames ctecoltypes ctecoltypmods ctecolcollations",
  WithClause: "ctes recursive location",
  ReturningClause: "options exprs",
  Alias: "aliasname colnames",
};
for (const [kind, fields] of Object.entries(FIELDS)) FIELDS[kind] = new Set(fields.split(" "));

/** The fields of a `kind` node the check does not know, as `kind.field`; an alias's too. */
function unknownFields(kind, node) {
  const own = Object.keys(node ?? {})
    .filter((key) => !FIELDS[kind].has(key))
    .map((key) => `${kind}.${key}`);
  return node?.alias ? [...own, ...unknownFields("Alias", node.alias)] : own;
}

/** The top-level AND conjuncts of an expression: reachable from its root through AND only. */
const conjuncts = (expression) =>
  expression?.BoolExpr?.boolop === "AND_EXPR"
    ? expression.BoolExpr.args.flatMap(conjuncts)
    : expression
      ? [expression]
      : [];

/** A plain call of the rule, schema-qualified, on one bare name: its name and whether it has no other argument. */
function ruleCall(node) {
  const call = node.FuncCall;
  const alias = single(call?.args?.[0]);
  if (names(call?.funcname).join(".") !== RULE || alias === undefined) return undefined;
  const { agg_order, agg_filter, agg_within_group, agg_star, agg_distinct, func_variadic, over } =
    call;
  if (
    agg_order ||
    agg_filter ||
    agg_within_group ||
    agg_star ||
    agg_distinct ||
    func_variadic ||
    over
  )
    return undefined;
  return { alias, plain: call.args.length === 1 };
}

/** One query level's FROM items, each with the joins above it (innermost first), and its joins. */
function fromItems(list, joins, level) {
  for (const node of list ?? []) {
    const join = node.JoinExpr;
    if (!join) {
      level.items.push({ node, joins });
      continue;
    }
    level.joins.push(join);
    fromItems([join.larg], [{ join, side: "larg" }, ...joins], level);
    fromItems([join.rarg], [{ join, side: "rarg" }, ...joins], level);
  }
  return level;
}

/** The name a FROM item is referred to by. */
function refname(node) {
  const [kind] = Object.keys(node);
  const item = node[kind];
  if (item.alias?.aliasname) return item.alias.aliasname;
  if (kind === "RangeVar") return item.relname;
  return names(item.functions?.[0]?.List?.items?.[0]?.FuncCall?.funcname).at(-1);
}

/**
 * The output column names of a query, as PostgreSQL names them (FigureColname), or undefined when the
 * check cannot list them.
 */
function queryColumns(node, levels) {
  const [kind] = Object.keys(node);
  // A set operation's branch is a SelectStmt without its node wrapper.
  const type = QUERIES.includes(kind) ? kind : "SelectStmt";
  const statement = QUERIES.includes(kind) ? node[kind] : node;
  if (unknownFields(type, statement).length) return undefined;
  if (statement.larg) return queryColumns(statement.larg, levels);
  if (statement.valuesLists)
    return new Set(statement.valuesLists[0].List.items.map((_, index) => `column${index + 1}`));
  // A SELECT names its target list; INSERT, UPDATE, DELETE and MERGE name only their RETURNING list.
  if (unknownFields("ReturningClause", statement.returningClause).length) return undefined;
  const targets = type === "SelectStmt" ? statement.targetList : statement.returningClause?.exprs;
  const columns = new Set();
  for (const { ResTarget: target } of targets ?? []) {
    if (unknownFields("ResTarget", target).length) return undefined;
    const figured = target.name ? [target.name] : figure(target.val, statement, levels);
    if (!figured) return undefined;
    for (const name of figured) columns.add(name);
  }
  return columns;
}

// A_Expr kinds PostgreSQL leaves unnamed (`?column?`); NULLIF is named `nullif`.
const UNNAMED_EXPRESSIONS = new Set([
  "AEXPR_OP",
  "AEXPR_OP_ANY",
  "AEXPR_OP_ALL",
  "AEXPR_DISTINCT",
  "AEXPR_NOT_DISTINCT",
  "AEXPR_IN",
  "AEXPR_LIKE",
  "AEXPR_ILIKE",
  "AEXPR_SIMILAR",
  "AEXPR_BETWEEN",
  "AEXPR_NOT_BETWEEN",
  "AEXPR_BETWEEN_SYM",
  "AEXPR_NOT_BETWEEN_SYM",
]);
// Expressions PostgreSQL leaves unnamed (FigureColnameInternal's default).
const UNNAMED = new Set(["A_Const", "BoolExpr", "NullTest", "BooleanTest", "ParamRef"]);
// Expressions PostgreSQL names by kind alone.
const NAMED = {
  GroupingFunc: "grouping",
  MergeSupportFunc: "merge_action",
  A_ArrayExpr: "array",
  RowExpr: "row",
  CoalesceExpr: "coalesce",
};

/**
 * Every column name PostgreSQL may give an unnamed output expression (parse_target.c,
 * FigureColnameInternal), or undefined when the check cannot tell. A superset is safe.
 */
function figure(value, statement, levels) {
  const [kind] = Object.keys(value);
  const node = value[kind];
  const unnamed = new Set(["?column?"]);
  if (kind === "ColumnRef") {
    const last = node.fields.at(-1);
    if (last.String) return new Set([last.String.sval]);
    if (!last.A_Star) return undefined;
    // A star expands to the columns of the statement's FROM items, an aliased join's renames included.
    const level = fromItems(
      [
        ...(statement.fromClause ?? []),
        ...(statement.usingClause ?? []),
        ...(statement.sourceRelation ? [statement.sourceRelation] : []),
      ],
      [],
      { items: [], joins: [] },
    );
    if (statement.relation) level.items.push({ node: { RangeVar: statement.relation } });
    const columns = new Set(level.joins.flatMap((join) => names(join.alias?.colnames)));
    for (const { node: item } of level.items) {
      const listed = outputs(item, levels);
      if (!listed) return undefined;
      for (const name of listed) columns.add(name);
    }
    return columns;
  }
  if (kind === "A_Indirection") {
    if (node.indirection.some((item) => item.A_Star)) return undefined;
    const field = node.indirection.filter((item) => item.String).at(-1);
    return field ? new Set([field.String.sval]) : figure(node.arg, statement, levels);
  }
  if (kind === "FuncCall") return new Set([names(node.funcname).at(-1)]);
  if (kind === "A_Expr") {
    if (node.kind === "AEXPR_NULLIF") return new Set(["nullif"]);
    return UNNAMED_EXPRESSIONS.has(node.kind) ? unnamed : undefined;
  }
  if (kind === "TypeCast" || kind === "CollateClause") {
    const inner = figure(node.arg, statement, levels);
    const type = kind === "TypeCast" ? [names(node.typeName.names).at(-1)] : [];
    return inner && new Set([...inner, ...type]);
  }
  if (kind === "SubLink") {
    if (node.subLinkType === "EXISTS_SUBLINK") return new Set(["exists"]);
    if (node.subLinkType === "ARRAY_SUBLINK") return new Set(["array"]);
    const first = node.subselect?.SelectStmt?.targetList?.[0]?.ResTarget?.name;
    return new Set(first ? [first, ...unnamed] : unnamed);
  }
  if (kind === "CaseExpr") {
    const fallback = node.defresult ? figure(node.defresult, statement, levels) : unnamed;
    return fallback && new Set([...fallback, "case"]);
  }
  if (kind === "MinMaxExpr") return new Set(["greatest", "least"]);
  if (NAMED[kind]) return new Set([NAMED[kind]]);
  return UNNAMED.has(kind) ? unnamed : undefined;
}

/**
 * The names under which a FROM item's columns could hold the table's row type, or undefined when the
 * check cannot list them. A table, view or function has no column of the row type (such definitions
 * are refused), so only a subquery's, a common table expression's or a table function's columns count.
 */
function outputs(node, levels) {
  const [kind] = Object.keys(node);
  const item = node[kind];
  if (!FIELDS[kind] || unknownFields(kind, item).length) return undefined;
  const renamed = names(item.alias?.colnames);
  let columns;
  if (kind === "RangeVar") {
    const cte =
      item.schemaname === undefined &&
      levels
        .flatMap((level) => level.ctes)
        .find((entry) => entry.CommonTableExpr.ctename === item.relname)?.CommonTableExpr;
    // SEARCH and CYCLE add columns of their own; CTE fields the check does not know fail closed.
    if (cte && unknownFields("CommonTableExpr", cte).length) return undefined;
    columns = cte ? queryColumns(cte.ctequery, levels) : [];
    if (cte && columns) columns = [...columns, ...names(cte.aliascolnames)];
  } else if (kind === "RangeSubselect") columns = queryColumns(item.subquery, levels);
  else if (kind === "RangeFunction") columns = [];
  else if (kind === "RangeTableFunc")
    columns = item.columns.map((column) => column.RangeTableFuncCol.colname);
  return columns && new Set([...columns, ...renamed]);
}

/** Why `alias` may not name the read `self` where its rule is applied, or undefined. */
function shadowed(alias, self, levels, found) {
  if (found.variables.has(alias)) return `a PL/pgSQL variable is also named ${alias}`;
  for (const [depth, level] of levels.entries()) {
    for (const item of level.items) {
      if (item === self) continue;
      if (depth === 0 && refname(item.node) === alias)
        return `another FROM item of its query is also named ${alias}`;
      const columns = outputs(item.node, levels.slice(depth));
      if (!columns) return `the check cannot list the columns of a FROM item in scope of ${alias}`;
      if (columns.has(alias)) return `${alias} also names a column of another FROM item in scope`;
    }
    for (const join of level.joins) {
      if (depth === 0 && join.alias?.aliasname === alias)
        return `another FROM item of its query is also named ${alias}`;
      if (names(join.alias?.colnames).includes(alias))
        return `${alias} also names a column of another FROM item in scope`;
    }
  }
  return undefined;
}

/**
 * One read's verdict: `{ alias, plain }` when the rule filters it (`plain` false for a call that can
 * admit bans), else `{ alias, why }`.
 */
function verdict(item, level, levels, found) {
  const alias = item.node.RangeVar.alias?.aliasname ?? TABLE;
  if (item.target === "InsertStmt" || item.target === "MergeStmt")
    return { alias, why: "it is an INSERT or MERGE target, which no WHERE filters" };
  // ON filters the read when the join cannot null-extend it; a join's alias hides the read beyond it.
  const clauses = [];
  let hidden = false;
  for (const { join, side } of item.joins) {
    const type = join.jointype;
    if (
      type === "JOIN_INNER" ||
      (type === "JOIN_LEFT" && side === "rarg") ||
      (type === "JOIN_RIGHT" && side === "larg")
    )
      clauses.push(join.quals);
    if (join.alias) {
      hidden = true;
      break;
    }
  }
  if (!hidden) clauses.push(level.where);
  const calls = clauses
    .flatMap(conjuncts)
    .map(ruleCall)
    .filter((call) => call?.alias === alias);
  if (!calls.length)
    return {
      alias,
      why: "no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
    };
  const why = shadowed(alias, item, levels, found);
  return why ? { alias, why } : { alias, plain: calls.some((call) => call.plain) };
}

/** Walks one query level: its FROM items are its reads, its WHERE and joins may filter them. */
function query(kind, statement, found, levels) {
  const sources = kind === "DeleteStmt" ? statement.usingClause : statement.fromClause;
  const level = fromItems(sources, [], {
    items: [],
    joins: [],
    where: statement.whereClause,
    ctes: statement.withClause?.ctes ?? [],
  });
  if (statement.relation)
    level.items.unshift({ node: { RangeVar: statement.relation }, joins: [], target: kind });
  // A parse-tree field the check does not know may hold a read or a name in scope: fail closed.
  const unknown = [
    ...unknownFields(kind, statement),
    ...unknownFields("WithClause", statement.withClause),
    ...unknownFields("ReturningClause", statement.returningClause),
    ...level.ctes.flatMap((cte) => unknownFields("CommonTableExpr", cte.CommonTableExpr)),
    ...level.joins.flatMap((join) => unknownFields("JoinExpr", join)),
    ...level.items.flatMap(({ node }) => {
      const [type] = Object.keys(node);
      return FIELDS[type] ? unknownFields(type, node[type]) : [];
    }),
  ];
  for (const field of new Set(unknown)) found.unread.push(`the parse-tree field ${field}`);
  const inner = [level, ...levels];
  for (const item of level.items) {
    if (ours(item.node.RangeVar)) found.reads.push(verdict(item, level, inner, found));
    else walk(item.node, found, inner);
  }
  for (const join of level.joins) walk({ ...join, larg: undefined, rarg: undefined }, found, inner);
  for (const [key, value] of Object.entries(statement)) {
    if (["fromClause", "usingClause", "relation"].includes(key)) continue;
    if (key === "larg" || key === "rarg") query("SelectStmt", value, found, inner);
    else walk(value, found, inner);
  }
}

/** A function's signature: its name and input argument types, as PostgreSQL's parser names them. */
function signature(node) {
  const inputs = (node.parameters ?? [])
    .map((parameter) => parameter.FunctionParameter)
    .filter(({ mode }) => !["FUNC_PARAM_OUT", "FUNC_PARAM_TABLE"].includes(mode));
  return `${names(node.funcname).join(".")}(${inputs.map(({ argType }) => typeName(argType)).join(",")})`;
}

/**
 * Walks a SQL parse tree into `reads` (a verdict per range over the table), `calls` (each call of the
 * rule) and `unread` (what the check cannot read: a string naming the table, dynamic SQL, a table
 * dump, a column of the table's row type). Column references, type names and regclass constants may
 * name the table: they read no rows. `levels` are the enclosing query levels, innermost first.
 */
function walk(node, found, levels = []) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, found, levels);
    return;
  }
  if (node === null || typeof node !== "object") {
    if (typeof node === "string" && MENTION.test(node)) found.unread.push(`the name ${node}`);
    return;
  }
  if (node.ColumnRef || node.TypeName) return;
  const kind = QUERIES.find((key) => node[key]);
  if (kind) return query(kind, node[kind], found, levels);
  // A statement inside a body may not drop, rename or replace the rule either.
  const [statement] = Object.keys(node);
  const swap =
    Object.keys(node).length === 1 &&
    statement.endsWith("Stmt") &&
    ruleSwap(statement, node[statement]);
  if (swap) found.unread.push(swap);
  if (node.ColumnDef && rowType(node.ColumnDef.typeName))
    found.unread.push("a column of the table's row type, which could stand in for a read's alias");
  // A field typed as a range (`relation`, a policy's `table`) holds it without its node wrapper.
  const range = node.RangeVar ?? (typeof node.relname === "string" ? node : undefined);
  if (range) {
    // A range outside a query's FROM, UPDATE or DELETE has no WHERE to filter it.
    if (ours(range))
      found.reads.push({
        alias: range.alias?.aliasname ?? TABLE,
        why: "it is not read through a query's FROM, UPDATE or DELETE",
      });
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
      levels,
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
    walk(call.args, found, levels);
    return;
  }
  if (TABLE_DUMP.test(callee.at(-1) ?? "")) {
    found.unread.push(`${callee.at(-1)}(…), which reads tables by name`);
    return;
  }
  if (QUERY_TEXT.has(callee.at(-1))) {
    dynamic(call.args?.[0], found);
    walk(call.args?.slice(1), found, levels);
    return;
  }
  for (const [key, value] of Object.entries(node)) if (!TYPED.has(key)) walk(value, found, levels);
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

/**
 * Why a statement other than the rule's one CREATE could change which function the rule's name
 * calls, if it could: it names `membership_in_force` (DROP, ALTER, RENAME, SET SCHEMA, a rename to
 * it), or it renames or drops the `clockgrove` schema. GRANT and REVOKE on the rule only change who
 * may call it.
 */
function ruleSwap(kind, node) {
  if (kind !== "GrantStmt" && kind !== "CallStmt" && RULE_NAME.test(JSON.stringify(node)))
    return `${kind} names membership_in_force; the check trusts only the rule's one CREATE`;
  const schema = (value) => value === "clockgrove";
  if (
    (kind === "RenameStmt" &&
      node.renameType === "OBJECT_SCHEMA" &&
      (schema(node.subname) || schema(node.newname))) ||
    (kind === "DropStmt" &&
      node.removeType === "OBJECT_SCHEMA" &&
      node.objects.some((object) => schema(object.String?.sval)))
  )
    return `${kind} renames or drops the clockgrove schema the rule and table live in`;
  return undefined;
}

/** True when `tree` defines a column of the table's row type. */
function columnOfRowType(tree) {
  if (Array.isArray(tree)) return tree.some(columnOfRowType);
  if (tree === null || typeof tree !== "object") return false;
  if (tree.ColumnDef && rowType(tree.ColumnDef.typeName)) return true;
  return Object.values(tree).some(columnOfRowType);
}

/** Why a statement that names the table but reads through no function or policy is refused, if it is. */
function definitionProblem(kind, node) {
  if (columnOfRowType(node))
    return "a column of the table's row type could stand in for a read's alias";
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
  const definedAt = new Map();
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
      // Each function signature and each policy is defined once, so an entry exempts one read.
      const defined =
        kind === "CreateFunctionStmt"
          ? signature(node)
          : kind === "CreatePolicyStmt" &&
            `${node.policy_name} ON ${node.table.schemaname ?? ""}.${node.table.relname}`;
      if (defined && definedAt.has(defined))
        problems.push(
          `${at}: ${defined} is defined again (first at ${definedAt.get(defined)}); define it once`,
        );
      else if (defined) definedAt.set(defined, at);
      if (kind === "CreateFunctionStmt" && names(node.funcname).join(".") === RULE) {
        definitions += 1;
        const [row, withBans] = (node.parameters ?? []).map((item) => item.FunctionParameter);
        const fixed =
          signature(node) === RULE_SIGNATURE &&
          !node.is_procedure &&
          row.name === "m" &&
          withBans.name === "with_bans" &&
          withBans.defexpr?.A_Const?.boolval?.boolval === undefined &&
          withBans.defexpr?.A_Const?.boolval !== undefined &&
          !node.returnType.setof &&
          typeName(node.returnType) === "bool";
        if (!fixed)
          problems.push(
            `${at}: ${RULE} must be (m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean`,
          );
        if (!node.sql_body)
          problems.push(
            `${at}: ${RULE} must have a SQL-standard body (RETURN …), parsed once where it is defined`,
          );
        else if (!requiresCommitted(node.sql_body))
          problems.push(`${at}: ${RULE} no longer requires committed_at <= statement_timestamp()`);
        continue;
      }
      if (kind === "CreateFunctionStmt" && names(node.funcname).at(-1) === "membership_in_force") {
        problems.push(
          `${at}: only ${RULE} may be named membership_in_force; another could stand in for it through search_path`,
        );
        continue;
      }
      if (kind !== "CreateFunctionStmt" && kind !== "CreatePolicyStmt") {
        // A policy is read where it is created; ALTER POLICY could loosen it without naming the table.
        const snippet = `${text.slice(lead.length).replace(/\s+/gu, " ").slice(0, 60)}…`;
        const swap = ruleSwap(kind, node);
        if (swap) {
          problems.push(`${at}: ${swap}: ${snippet}`);
          continue;
        }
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
          // The policy's table is the expression's one FROM item; the expression is its WHERE.
          const found = scope();
          const level = { items: [{ node: { RangeVar: table }, joins: [] }], joins: [], ctes: [] };
          level.where = expression;
          if (own) found.reads.push(verdict(level.items[0], level, [level], found));
          walk(expression, found, [level]);
          scopes.push([`${name} (${label})`, found]);
        }
      } else {
        name = signature(node);
        const found = scope();
        const option = (key) => node.options?.find((item) => item.DefElem?.defname === key);
        const language = (option("language")?.DefElem.arg.String.sval ?? "sql").toLowerCase();
        const body = names(option("as")?.DefElem.arg.List.items).join("\n");
        // A function result of the row type could stand in for a read's alias as a column.
        const outputs = (node.parameters ?? []).filter(
          ({ FunctionParameter: parameter }) =>
            parameter.mode !== "FUNC_PARAM_IN" &&
            parameter.mode !== "FUNC_PARAM_DEFAULT" &&
            parameter.mode !== "FUNC_PARAM_VARIADIC" &&
            rowType(parameter.argType),
        );
        if (rowType(node.returnType) || outputs.length)
          found.unread.push(
            "a result of the table's row type, which could stand in for a read's alias",
          );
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
            if (tree) {
              // A PL/pgSQL variable may win over a range of the same name (variable_conflict).
              const compiled = tree.plpgsql_funcs[0].PLpgSQL_function;
              for (const datum of compiled.datums ?? [])
                for (const value of Object.values(datum))
                  if (typeof value.refname === "string") found.variables.add(value.refname);
              // `ALIAS FOR` names a variable too.
              for (const { PLpgSQL_alias: alias } of compiled.aliases ?? [])
                found.variables.add(alias.name);
              walkPlpgsql(tree, found);
            }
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
        for (const read of found.reads)
          references.set(read.alias, [...(references.get(read.alias) ?? []), read]);
        for (const call of found.calls) {
          if (call.plain) continue;
          const key = `${name}:${call.alias}`;
          if (call.qualified && bans.has(key)) used.add(key);
          else
            problems.push(
              `${at}: ${label} calls ${call.qualified ? RULE : "an unqualified or other membership_in_force"}(${call.alias}, …), which can admit bans, outside the sites listed for it`,
            );
        }
        for (const [alias, reads] of references) {
          const key = `${name}:${alias}`;
          const count = reads.length;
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
          // A call that can admit bans filters its read only at a listed site.
          const unfiltered = reads.filter(
            (read) => !(read.plain || (read.plain === false && bans.has(key))),
          );
          if (unfiltered.length > exempt) {
            const why = unfiltered.map(
              (read) => read.why ?? "its call can admit bans outside the sites listed for it",
            );
            problems.push(
              `${at}: ${label} reads world_memberships as ${alias} ${count - exempt} time(s), but ${RULE}(${alias}) filters ${count - unfiltered.length}: ${[...new Set(why)].join("; ")}`,
            );
          }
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
  // 25 on are the shapes issue 1253's review found passing; from line 49, the shapes of issue 1262,
  // where the rule does not filter its own read (line 49, the rule in JOIN … ON, passes); from line
  // 64, those of issue 1269's review.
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
    // Issue 1262: the rule must filter its own read, as a top-level AND conjunct, on that read's name.
    reads(
      "cj",
      "SELECT EXISTS (SELECT FROM clockgrove.worlds w JOIN clockgrove.world_memberships m ON m.world_id = w.world_id AND clockgrove.membership_in_force(m) LEFT JOIN clockgrove.world_memberships o ON clockgrove.membership_in_force(o))",
    ),
    reads(
      "sel",
      "SELECT EXISTS (SELECT clockgrove.membership_in_force(m) FROM clockgrove.world_memberships m)",
    ),
    reads(
      "orr",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE m.principal_id = '' AND (clockgrove.membership_in_force(m) OR true))",
    ),
    reads(
      "nt",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE NOT clockgrove.membership_in_force(m))",
    ),
    reads(
      "cs",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE CASE WHEN clockgrove.membership_in_force(m) THEN true ELSE true END)",
    ),
    reads(
      "nn",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m) IS NOT NULL)",
    ),
    reads(
      "co",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m WHERE coalesce(clockgrove.membership_in_force(m), true))",
    ),
    reads(
      "tw",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m) AND EXISTS (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m) AND clockgrove.membership_in_force(m))",
    ),
    reads(
      "un",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m) OR EXISTS (SELECT FROM unnest(ARRAY[]::clockgrove.world_memberships[]) m WHERE clockgrove.membership_in_force(m))",
    ),
    reads(
      "pm",
      "SELECT clockgrove.membership_in_force(m) OR EXISTS (SELECT FROM clockgrove.world_memberships m)",
      "sql",
      "m clockgrove.world_memberships",
    ),
    reads(
      "lp",
      "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m LEFT JOIN clockgrove.worlds w ON clockgrove.membership_in_force(m))",
    ),
    // A name in scope that could stand for the row instead of the read: a column, a variable.
    reads(
      "sc",
      "SELECT EXISTS (SELECT FROM (SELECT w AS m FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w)) s, LATERAL (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m)) l)",
    ),
    reads(
      "pv",
      "#variable_conflict use_variable DECLARE m clockgrove.world_memberships; BEGIN RETURN EXISTS (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m)); END",
      "plpgsql",
    ),
    "CREATE TABLE clockgrove.mrow (m clockgrove.world_memberships);",
    "CREATE FUNCTION clockgrove.rr() RETURNS SETOF clockgrove.world_memberships LANGUAGE sql AS $$ SELECT 1 $$;",
    // Issue 1269's review: a DML CTE's RETURNING, NULLIF, an aliased join's renames, ALIAS FOR.
    reads(
      "dm",
      "WITH c AS (DELETE FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w) RETURNING w) SELECT EXISTS (SELECT FROM c, LATERAL (SELECT FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w)) l)",
    ),
    reads(
      "du",
      "WITH c AS (UPDATE clockgrove.worlds SET world_id = world_id RETURNING (SELECT w FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w) LIMIT 1) AS m) SELECT EXISTS (SELECT FROM c, LATERAL (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m)) l)",
    ),
    reads(
      "ni",
      "SELECT EXISTS (SELECT FROM (SELECT NULLIF(w, NULL) FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w)) s, LATERAL (SELECT FROM clockgrove.world_memberships AS nullif WHERE clockgrove.membership_in_force(nullif)) l)",
    ),
    reads(
      "jr",
      "SELECT EXISTS (SELECT FROM (SELECT * FROM ((SELECT w AS z FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w)) b CROSS JOIN (SELECT 1 AS x) c) AS j(m, y)) s, LATERAL (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m)) l)",
    ),
    reads(
      "af",
      "#variable_conflict use_variable DECLARE m ALIAS FOR q; BEGIN RETURN EXISTS (SELECT FROM clockgrove.world_memberships m WHERE clockgrove.membership_in_force(m)); END",
      "plpgsql",
      "q clockgrove.world_memberships",
    ),
    // An entry exempts one read however often its function is defined.
    reads("dup", "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m)", "sql", "p text"),
    reads("dup", "SELECT EXISTS (SELECT FROM clockgrove.world_memberships m)", "sql", "p text"),
    // The rule the check trusts cannot be dropped, moved, renamed, replaced or shadowed.
    "ALTER FUNCTION clockgrove.perm(text) RENAME TO membership_in_force;",
    "DROP FUNCTION clockgrove.membership_in_force;",
    "ALTER FUNCTION clockgrove.membership_in_force SET SCHEMA public;",
    "CREATE FUNCTION public.membership_in_force(m text) RETURNS boolean LANGUAGE sql RETURN true;",
    "ALTER SCHEMA clockgrove RENAME TO old;",
    reads("dr", "BEGIN DROP FUNCTION clockgrove.membership_in_force; RETURN true; END", "plpgsql"),
  ].join("\n");
  assert.deepEqual(
    membershipProblems(
      [["a.sql", fixture]],
      new Map([
        ["clockgrove.k():y", "fixture"],
        ["clockgrove.f", "fixture"],
        ["clockgrove.al(text):m", "fixture"],
        ["clockgrove.dup(text):m", "fixture"],
        ["pol ON clockgrove.world_memberships:world_memberships", "fixture"],
      ]),
      new Map([
        ["r ON clockgrove.world_memberships:world_memberships", "fixture"],
        ["clockgrove.bs(text):m", "fixture"],
      ]),
      new Map([["clockgrove.up()", "fixture"]]),
    ),
    [
      "a.sql:2: clockgrove.f() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:3: clockgrove.g() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:4: p ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:5: clockgrove.h() reads world_memberships as x 2 time(s), but clockgrove.membership_in_force(x) filters 1: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:8: clockgrove.b() calls clockgrove.membership_in_force(b, …), which can admit bans, outside the sites listed for it",
      "a.sql:8: clockgrove.b() reads world_memberships as b 1 time(s), but clockgrove.membership_in_force(b) filters 0: its call can admit bans outside the sites listed for it",
      "a.sql:10: clockgrove.pr() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:11: clockgrove.q() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:12: u ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:13: ALTER POLICY can loosen a policy the check has read; change the CREATE POLICY instead: ALTER POLICY r ON clockgrove.world_memberships USING (true)…",
      "a.sql:14: the check cannot read this ViewStmt; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE VIEW clockgrove.v AS SELECT * FROM clockgrove.world_m…",
      "a.sql:15: clockgrove.a() reads world_memberships as z 1 time(s), but clockgrove.membership_in_force(z) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:17: clockgrove.s() reads world_memberships as s 1 time(s), but clockgrove.membership_in_force(s) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:18: clockgrove.t() reads world_memberships as t 1 time(s), but clockgrove.membership_in_force(t) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:19: clockgrove.n() reads world_memberships as n 1 time(s), but clockgrove.membership_in_force(n) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:20: clockgrove.c() calls clockgrove.membership_in_force(r, …), which can admit bans, outside the sites listed for it",
      "a.sql:21: the check cannot read this CreateTableAsStmt; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TABLE clockgrove.copy AS SELECT * FROM clockgrove.wor…",
      "a.sql:22: clockgrove.d() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      'a.sql:23: clockgrove.e(): the check cannot parse its body: syntax error at or near ")"',
      "a.sql:24: clockgrove.sx(): the check cannot read schema_to_xml(…), which reads tables by name",
      "a.sql:25: clockgrove.bs(text) calls an unqualified or other membership_in_force(m, …), which can admit bans, outside the sites listed for it",
      "a.sql:25: clockgrove.bs(text) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:26: clockgrove.bs(int4) calls clockgrove.membership_in_force(m, …), which can admit bans, outside the sites listed for it",
      "a.sql:26: clockgrove.bs(int4) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: its call can admit bans outside the sites listed for it",
      "a.sql:27: pa ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:28: po ON clockgrove.worlds (USING) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:29: ALTER POLICY can loosen a policy the check has read; change the CREATE POLICY instead: ALTER POLICY q ON clockgrove.worlds USING (true)…",
      "a.sql:30: pol ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:31: a grant on a table to PUBLIC gives every role its rows the policies admit; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: GRANT SELECT ON clockgrove.world_memberships TO PUBLIC…",
      "a.sql:32: ALTER TABLE AT_AddInherit can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.world_memberships INHERIT clockgrove.…",
      "a.sql:33: ALTER TABLE AT_AttachPartition can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.mp ATTACH PARTITION clockgrove.world_…",
      "a.sql:34: ALTER TABLE AT_DisableRowSecurity can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.world_memberships DISABLE ROW LEVEL S…",
      "a.sql:35: ALTER TABLE AT_NoForceRowSecurity can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.world_memberships NO FORCE ROW LEVEL …",
      "a.sql:36: an inherited, partitioned or partition table can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TABLE clockgrove.mchild () INHERITS (clockgrove.world…",
      "a.sql:37: a transition table exposes its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TRIGGER tt AFTER UPDATE ON clockgrove.world_membershi…",
      "a.sql:38: allowlist entry clockgrove.al(text):m must match exactly one read; clockgrove.al(text) has 2",
      "a.sql:38: clockgrove.al(text) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:39: clockgrove.al(int4) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:40: clockgrove.uni() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:41: clockgrove.unp() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:42: clockgrove.lu(): the check cannot parse its body: PostgreSQL's PL/pgSQL parser returned no function body",
      "a.sql:43: clockgrove.ex(): the check cannot read dynamic SQL from a non-constant query string",
      "a.sql:44: clockgrove.ef(): the check cannot read dynamic SQL from a non-constant query string",
      "a.sql:45: clockgrove.ee() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:46: clockgrove.qx(): the check cannot read dynamic SQL from a non-constant query string",
      'a.sql:47: clockgrove.up(): the check cannot parse its body: "e.x" is not a known variable',
      "a.sql:48: clockgrove.as() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:50: clockgrove.sel() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:51: clockgrove.orr() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:52: clockgrove.nt() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:53: clockgrove.cs() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:54: clockgrove.nn() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:55: clockgrove.co() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:56: clockgrove.tw() reads world_memberships as m 2 time(s), but clockgrove.membership_in_force(m) filters 1: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:57: clockgrove.un() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:58: clockgrove.pm(clockgrove.world_memberships) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:59: clockgrove.lp() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:60: clockgrove.sc() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:61: clockgrove.pv() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: a PL/pgSQL variable is also named m",
      "a.sql:62: a column of the table's row type could stand in for a read's alias; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE TABLE clockgrove.mrow (m clockgrove.world_memberships…",
      "a.sql:63: clockgrove.rr(): the check cannot read a result of the table's row type, which could stand in for a read's alias",
      "a.sql:64: clockgrove.dm() reads world_memberships as w 2 time(s), but clockgrove.membership_in_force(w) filters 1: w also names a column of another FROM item in scope",
      "a.sql:65: clockgrove.du() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:66: clockgrove.ni() reads world_memberships as nullif 1 time(s), but clockgrove.membership_in_force(nullif) filters 0: nullif also names a column of another FROM item in scope",
      "a.sql:67: clockgrove.jr() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:68: clockgrove.af(clockgrove.world_memberships) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: a PL/pgSQL variable is also named m",
      "a.sql:70: clockgrove.dup(text) is defined again (first at a.sql:69); define it once",
      "a.sql:71: RenameStmt names membership_in_force; the check trusts only the rule's one CREATE: ALTER FUNCTION clockgrove.perm(text) RENAME TO membership_in…",
      "a.sql:72: DropStmt names membership_in_force; the check trusts only the rule's one CREATE: DROP FUNCTION clockgrove.membership_in_force…",
      "a.sql:73: AlterObjectSchemaStmt names membership_in_force; the check trusts only the rule's one CREATE: ALTER FUNCTION clockgrove.membership_in_force SET SCHEMA pub…",
      "a.sql:74: only clockgrove.membership_in_force may be named membership_in_force; another could stand in for it through search_path",
      "a.sql:75: RenameStmt renames or drops the clockgrove schema the rule and table live in: ALTER SCHEMA clockgrove RENAME TO old…",
      "a.sql:76: clockgrove.dr(): the check cannot read DropStmt names membership_in_force; the check trusts only the rule's one CREATE",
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
        [
          "t.sql",
          `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships, with_bans boolean DEFAULT true) RETURNS boolean LANGUAGE sql RETURN m.committed_at <= pg_catalog.statement_timestamp();`,
        ],
        ["x.sql", "CREATE FUNCTION clockgrove.x( SELECT FROM clockgrove.world_memberships;"],
      ],
      new Map(),
      new Map(),
      new Map(),
    ),
    [
      "r.sql:1: clockgrove.membership_in_force must be (m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean",
      "r.sql:1: clockgrove.membership_in_force must have a SQL-standard body (RETURN …), parsed once where it is defined",
      "s.sql:1: clockgrove.membership_in_force(clockgrove.world_memberships) is defined again (first at r.sql:1); define it once",
      "s.sql:1: clockgrove.membership_in_force must be (m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean",
      "s.sql:1: clockgrove.membership_in_force no longer requires committed_at <= statement_timestamp()",
      "t.sql:1: clockgrove.membership_in_force must be (m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean",
      'x.sql: PostgreSQL\'s parser refuses the file: syntax error at or near "SELECT"',
      "clockgrove.membership_in_force is defined 3 times in db/schema; expected once",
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
    `membership in force: PostgreSQL's parser read all ${files.length} schema files; every world_memberships read is filtered by ${RULE} or is one of ${ALLOWED.size} allowed, with bans at ${BANS.size} sites`,
  );
}
