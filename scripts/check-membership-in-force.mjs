// One membership in-force rule (issue 1209): every function, procedure and row policy in
// db/schema/*.sql that reads `clockgrove.world_memberships` applies
// `clockgrove.membership_in_force(<alias>)` to each read, or the read is the one ALLOWED entry for its
// function and alias. The check reads PostgreSQL's own parse trees (`libpg-query`, issue 1213), so
// comments and string contents never count as code. A read is a range over the table; its alias is
// the range's alias, else the table name (a policy's own table, a bare FROM). Each read is filtered
// (issue 1262): `clockgrove.membership_in_force(<alias>)` is a top-level AND conjunct of that read's
// own WHERE, of a JOIN … ON that filters it, or of the policy's USING or WITH CHECK, and `<alias>` can
// name nothing else in scope there: no other FROM item, output column or PL/pgSQL variable.
//
// A function that must put SQL together is held to its reviewed form (DYNAMIC, issue 2172).
// The check accepts only the SQL the schema uses (PR 1269's review), so it fails closed by
// construction: each node kind with its known fields and enum values (FORMS, PLPGSQL_FORMS), the
// statements a file or a body may hold, the built-in functions, operators and types the schema
// calls, the functions a FROM may call, and the settings it may set. Anything else fails with its
// node path. Types resolve against db/schema's own tables, so the table's row type appears only in
// the rule itself. The rule must parse to RULE_SQL exactly. Each function and policy is defined once,
// so an entry exempts one read. Any other call form can admit bans and is allowed only at a BANS
// site, still schema-qualified. Allowlist and bans entries name a function by its signature.
//
// Where the check would have to model how PostgreSQL names or scopes a form to stay sound, it
// refuses the form instead (PR 1269's third review). In a statement that reads the table (`guard`):
// a scalar subquery whose first output is a `*`, a common table expression name used twice, and a
// non-recursive common table expression that names itself or a later sibling. In scope of a read: a
// FROM item with an alias column list. In a read's own WHERE, ON or policy expression: a call of
// any function but the rule and those in BESIDE. The table's own definition, its triggers and their
// functions are PINNED by parse tree, and row security must be enabled and forced once each. A
// statement writes only db/schema's relations. `pnpm check` runs this through
// scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadModule, parsePlPgSQLSync, parseSync, scanSync } from "libpg-query";

await loadModule();

const RULE = "clockgrove.membership_in_force";
const TABLE = "world_memberships";
const MENTION = /world_memberships/iu;
// The rule as reviewed. Its one CREATE in db/schema must parse to this tree, locations aside, so a
// change to the rule is a change to this check.
export const RULE_SQL =
  "CREATE FUNCTION clockgrove.membership_in_force(m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE RETURN m.committed_at <= pg_catalog.statement_timestamp() AND ((m.revoked_at IS NULL AND m.banned_at IS NULL) OR (with_bans AND m.banned_at IS NOT NULL));";
// ALTER TABLE subcommands of another table that cannot expose the table's rows. Any other subcommand
// of a statement that names the table fails, or any the grammar below refuses outright. A statement
// on the table itself must be PINNED.
const TABLE_CHANGES = new Set([
  "AT_AddColumn",
  "AT_AddConstraint",
  "AT_EnableRowSecurity",
  "AT_ForceRowSecurity",
]);
// Fields that hold a type name without its node wrapper: a type may name the table, and reads no rows.
const TYPED = new Set(["typeName", "argType", "returnType"]);
// PL/pgSQL expression parse modes (PostgreSQL's RawParseMode): a statement, an expression, or an
// assignment `target := value`.
const STATEMENT = 0;
const EXPRESSION = 2;

// The one read of a function the rule does not cover, by `<signature>:<alias>`: the entry must match
// exactly one read. A stale entry fails.
export const ALLOWED = new Map([
  [
    "clockgrove.request_player_erasure(text,text,jsonb):history",
    "Check that the subject played in this family, including former players. Only the verified player can request erasure.",
  ],
  [
    "clockgrove.retire_player_journal(text,text,text):world_memberships",
    "Privileged player erasure revokes all memberships including future commitments and copies. It grants no access.",
  ],
  [
    "clockgrove_management.admit_world_guest(text,text,text,text,text):world_memberships",
    "Guest admission (issue 1761) inserts a guest's own memberships with ON CONFLICT DO NOTHING, so a membership the guest already holds, revoked or banned included, is never re-granted. It reads no row.",
  ],
  [
    "clockgrove.copy_town_membership(text,text,text,text,text):world_memberships",
    "Entering a private world (issue 2165) inserts a person's own town memberships, themselves read through the rule, with ON CONFLICT DO NOTHING, so a membership they already hold there, revoked or banned included, is never re-granted.",
  ],
  [
    "clockgrove.retire_physical_branch(text,text,text):world_memberships",
    "Branch retirement deletes the retired branch's own membership rows. It admits no one: only the world's registered system principal may call it.",
  ],
  [
    "clockgrove.delete_kept_worlds(text,text[]):world_memberships",
    "Expiry (issue 2164) deletes an expired kept world's own membership rows with the world. It admits no one: only the expiry function and offline save owner call it.",
  ],
  [
    "clockgrove.delete_kept_worlds(text,text[]):bootstrap",
    "Remove the private guest’s unused town memberships at expiry. This grants no access.",
  ],
  [
    "clockgrove.delete_kept_worlds(text,text[]):remaining",
    "Any remaining membership, including a ban, must protect the identity from deletion.",
  ],
  [
    "clockgrove.delete_kept_worlds(text,text[]):departing",
    "Collect even revoked guests for identity cleanup when the world goes.",
  ],
  [
    "clockgrove.branch_membership_revoked(text,text,text,text,text):local_member",
    "A refusal read: any revoked branch-local row withdraws the membership the branch inherits from the live timeline, whatever its commit time. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.runtime_private_spaces():local_member",
    "A refusal read, as in physical_branch_member: a revoked row on a timeline nearer the fork withdraws the private reach an ancestor's membership gives there. The rule would hide exactly the rows that refuse.",
  ],
  [
    "clockgrove.moderation_principal_life_ended_at(text,text,text):ended",
    "Retention (issue 270) retires a principal's moderation record 2 years after their life in the world ended: it reads exactly the memberships the rule excludes, revoked or banned, for their latest end, and none while any is neither. It admits no one.",
  ],
  [
    "clockgrove.summary_observable_spaces(text,text,text):m",
    "Lists candidate spaces from the caller's membership rows. Every candidate is then admitted only by feed_cursor_owner and summary_event_observable, which apply the rule.",
  ],
]);

// The only sites that may call the rule in another form than `(alias)`, which can admit bans.
export const BANS = new Map([
  [
    "clockgrove.restore_visitor(text,text,text):m",
    "Only the owner reversal restores the memberships stamped by a matching removal, after the last active removal.",
  ],
  [
    "clockgrove.play_membership(text,text,text,text,text):m",
    "Tell the claiming member when the owner banned the player. Returns only identity and ban status.",
  ],
  [
    "clockgrove.enter_world(text,text,text):m",
    "A current play invitation clears only a prior player removal for this caller, never a moderation ban.",
  ],
  [
    "clockgrove.scoped_play_membership(text,text,text,text,text,text):m",
    "The scoped membership function returns a banned membership so the reader can answer 'banned'; the reader returns no roles or grants for it.",
  ],
  [
    "clockgrove.caller_membership_stamp(text,text,text,text,text,text):m",
    "Digests the row scoped_play_membership would return to the caller, banned included, so a ban changes the stamp; it returns only a hash, never roles or grants.",
  ],
]);

// The table as reviewed, by the digest of each statement's parse tree, locations aside: every CREATE
// TABLE, ALTER TABLE, CREATE INDEX and CREATE TRIGGER on it, and every function one of its triggers
// executes. Such a statement outside this list fails, and so does an entry no statement matches, so
// a column, a CHECK, a DEFAULT, an index expression, a trigger's timing or events, or the trigger
// function's body cannot change without this list changing, under review. A failure prints the
// statement's digest.
export const PINNED = new Map([
  [
    "a72c8c7b22f63f131a968e056ad94400",
    "clockgrove.forget_turn_media(): deletes delayed media for OLD's principal on that timeline and its branches only when no membership there remains in force after a crossing.",
  ],
  [
    "fdd5bdb0ffe13c2631c35e1f587c0e56",
    "The deferred constraint trigger membership_ends_turn_media: AFTER DELETE OR UPDATE, executing forget_turn_media at commit.",
  ],
  [
    "8a3552ccd4ef92d09526336584b556fc",
    "guard_visitor_admission locks and checks the joining principal for active removal and pending family erasure.",
  ],
  [
    "06522534bd6b51ac49771c202090d350",
    "guard_visitor_admission runs on insertion and reactivation, before admitting a player.",
  ],
  [
    "93e1e999ab7b347bcb5f3fe9a8831ee5",
    "owner_join observes only current non-actor command memberships on accepted entry.",
  ],
  [
    "84f1ddc79a99232d97c1e40177182805",
    "record_owner_event takes the joining child scope and commit time. Its guest visit read checks membership_in_force.",
  ],
  [
    "563f08c310886968e4c3be15f32203e5",
    "Nullable pending_entry records the prior rights until visitor.join settles.",
  ],
  ["47540bb7823334a68d0a8371fcbbbd9e", "CREATE TABLE: its columns and the ban-revokes CHECK"],
  ["b40ea0051dd5ad2f5b9fb70075b22b6c", "ALTER TABLE … FORCE ROW LEVEL SECURITY"],
  ["d6e52d9b6e756405a6c6d8486b0fff08", "ALTER TABLE … ENABLE ROW LEVEL SECURITY"],
  ["5c4ba5289ebda4577e7978ba36332d93", "the primary key world_memberships_pkey"],
  ["2d453e4309a6eee8cb8ce5615038c445", "the index world_memberships_principal"],
  ["d1aa0f2a9109467bf631a4dfdf9f93a8", "the foreign key to tenant_principals"],
  ["edae479ad44a5dcd3ce2fb9d001e804b", "the foreign key to timelines"],
  [
    "c91c4e9946098f189d566d001e62c804",
    "The row trigger retrieval_membership_invalidation: AFTER INSERT OR UPDATE OR DELETE, executing invalidate_retrieval_cache.",
  ],
  [
    "ad67569c57cf7b1cb0f43076072d62e9",
    "clockgrove.invalidate_retrieval_cache(): evicts the written row's world from the retrieval cache; it reads only tenant_id and world_id of OLD and NEW, and returns NULL.",
  ],
  [
    "a689f055c6a973b7c7e822c1951fac1e",
    "The deferred constraint trigger membership_ends_news: AFTER DELETE OR UPDATE, executing forget_member_news at commit.",
  ],
  [
    "34744c45c4dafb227a387f3e2ad854f9",
    "clockgrove.forget_member_news(): deletes the news agreement of a member with no membership left in force, by the rule (issue 2210), and what was registered in a place where they have none left (issue 2086); it reads only the scope, place and principal of OLD, and returns NULL.",
  ],
]);

// The functions that run SQL they put together, by signature, each with the digest of its parse tree.
// The check cannot read such SQL, so it holds the function to its reviewed form instead: a change
// fails until the digest changes, under review, and so does any mention of the table. Whatever names
// the relations such a function reaches is listed too.
export const DYNAMIC = new Map([
  // Issue 2172: puts the rows of the stores `undo_stores()` names back to what `undo_images` holds.
  ["clockgrove.take_back(jsonb,bool)", "b74dd1d7c5cb52849f1b5aad8171fa3f"],
  ["clockgrove.undo_stores()", "0689416abad433c651c225dad5cbbb6d"],
]);

// The functions a read's own WHERE, JOIN … ON or policy expression may call beside the rule.
// PostgreSQL fixes no order between the conjuncts of a clause, so any other call there could run on a
// row the rule goes on to refuse. Each is read-only: a built-in without side effects, or a function
// of db/schema, which must be STABLE or IMMUTABLE. A stale entry fails.
export const BESIDE = new Set([
  "current_setting",
  "jsonb_typeof",
  "left",
  "pg_visible_in_snapshot",
  "clockgrove.changeset_author",
  "clockgrove.mcp_install_authorized",
  "clockgrove.membership_reaches",
  "clockgrove.physical_branch_member",
  "clockgrove.runtime_actor_memory_reader",
  "clockgrove.runtime_can_access",
  "clockgrove.runtime_conversation_participant",
  "clockgrove.runtime_principal_id",
  "clockgrove.runtime_tenant_id",
  "clockgrove.usage_webhook_authority",
  "clockgrove.world_is_ready",
]);

// The grammar: each node kind the schema uses, with its fields as libpg-query 18 (`@pgsql/types`
// 18.0.0) names them, and `field{A|B}` for the enum values allowed. A kind, field or value outside it
// fails, such as MERGE, ALTER FUNCTION, DROP, RENAME, OWNER TO, OUT parameters, INTERSECT or a FULL
// JOIN, or a field a new parser version adds. Pseudo-kinds name the typed fields the parser emits
// without a node wrapper (BARE).
const FORMS = {
  A_ArrayExpr: "elements list_start list_end location",
  A_Const: "sval location boolval ival isnull fval",
  A_Expr:
    "kind{AEXPR_OP|AEXPR_OP_ANY|AEXPR_OP_ALL|AEXPR_NULLIF|AEXPR_IN|AEXPR_BETWEEN|AEXPR_NOT_BETWEEN|AEXPR_DISTINCT|AEXPR_NOT_DISTINCT|AEXPR_LIKE} name lexpr rexpr location rexpr_list_start rexpr_list_end",
  A_Indices: "uidx",
  A_Indirection: "arg indirection",
  A_Star: "",
  AccessPriv: "priv_name cols",
  Alias: "aliasname colnames",
  AlterTableCmd:
    "subtype{AT_AddColumn|AT_AddConstraint|AT_AddIdentity|AT_EnableRowSecurity|AT_ForceRowSecurity|AT_DisableTrig|AT_EnableTrig|AT_SetCompression} behavior{DROP_RESTRICT} def name",
  AlterTableStmt: "relation cmds objtype{OBJECT_TABLE}",
  BoolExpr: "boolop{AND_EXPR|OR_EXPR|NOT_EXPR} args location",
  Boolean: "boolval",
  BooleanTest: "arg booltesttype{IS_TRUE|IS_NOT_TRUE} location",
  CaseExpr: "arg args defresult location",
  CaseWhen: "expr result location",
  CoalesceExpr: "args location",
  CollateClause: "arg collname location",
  ColumnDef: "colname typeName is_local constraints location collClause",
  ColumnRef: "fields location",
  CommonTableExpr: "ctename aliascolnames ctematerialized ctequery location",
  Constraint:
    "contype{CONSTR_NOTNULL|CONSTR_DEFAULT|CONSTR_CHECK|CONSTR_PRIMARY|CONSTR_UNIQUE|CONSTR_FOREIGN|CONSTR_IDENTITY|CONSTR_GENERATED} is_enforced initially_valid location raw_expr conname keys pktable fk_attrs pk_attrs fk_matchtype fk_upd_action fk_del_action generated_when options generated_kind skip_validation deferrable initdeferred",
  CreateFunctionStmt: "funcname parameters returnType options sql_body",
  CreatePolicyStmt: "policy_name table cmd_name permissive roles qual with_check",
  CreateSchemaStmt: "schemaname",
  CreateStmt: "relation tableElts oncommit{ONCOMMIT_NOOP}",
  CreateTrigStmt:
    "trigname relation funcname args row events timing transitionRels columns whenClause isconstraint deferrable initdeferred",
  DefElem:
    "defname{language|as|volatility|security|set|parallel|strict|security_invoker|rows|sequence_name|start|increment|minvalue|maxvalue|cache} arg defaction{DEFELEM_UNSPEC} location arg_location",
  DeleteStmt: "relation whereClause withClause",
  DiscardStmt: "target{DISCARD_PLANS}",
  DoStmt: "args",
  Float: "fval",
  FuncCall:
    "funcname args funcformat{COERCE_EXPLICIT_CALL|COERCE_SQL_SYNTAX} location agg_star agg_distinct agg_order over agg_filter",
  FunctionParameter: "name argType mode{FUNC_PARAM_DEFAULT|FUNC_PARAM_TABLE} location defexpr",
  GrantStmt:
    "is_grant targtype{ACL_TARGET_OBJECT} objtype{OBJECT_SCHEMA|OBJECT_FUNCTION|OBJECT_TABLE|OBJECT_SEQUENCE} objects privileges grantees behavior{DROP_RESTRICT}",
  IndexElem:
    "name ordering{SORTBY_DEFAULT|SORTBY_DESC} nulls_ordering{SORTBY_NULLS_DEFAULT|SORTBY_NULLS_FIRST} expr opclass",
  IndexStmt: "idxname relation accessMethod indexParams whereClause unique indexIncludingParams",
  InferClause: "indexElems location conname",
  InsertStmt:
    "relation cols selectStmt onConflictClause override{OVERRIDING_NOT_SET|OVERRIDING_SYSTEM_VALUE} returningClause",
  Integer: "ival",
  JoinExpr: "jointype{JOIN_INNER|JOIN_LEFT} larg rarg quals usingClause",
  JsonFormat: "format_type{JS_FORMAT_DEFAULT} encoding{JS_ENC_DEFAULT} location",
  JsonIsPredicate: "expr format item_type{JS_TYPE_OBJECT} location",
  List: "items",
  LockStmt: "relations mode",
  LockingClause:
    "strength{LCS_FORUPDATE|LCS_FORSHARE|LCS_FORNOKEYUPDATE|LCS_FORKEYSHARE} waitPolicy lockedRels",
  MinMaxExpr: "op{IS_GREATEST|IS_LEAST} args location",
  NamedArgExpr: "arg name argnumber location",
  NullTest: "arg nulltesttype{IS_NULL|IS_NOT_NULL} location",
  ObjectWithArgs: "objname objargs objfuncargs",
  OnConflictClause:
    "action{ONCONFLICT_NOTHING|ONCONFLICT_UPDATE} infer location targetList whereClause",
  ParamRef: "number location",
  RangeFunction: "functions alias ordinality lateral coldeflist",
  RangeSubselect: "subquery alias lateral",
  RangeVar: "schemaname relname inh relpersistence alias location",
  ResTarget: "name val location",
  ReturnStmt: "returnval",
  ReturningClause: "exprs",
  RoleSpec: "roletype{ROLESPEC_CSTRING|ROLESPEC_PUBLIC} rolename location",
  RowExpr: "args row_format{COERCE_IMPLICIT_CAST|COERCE_EXPLICIT_CALL} location",
  SQLValueFunction: "op{SVFOP_CURRENT_USER} typmod location",
  SelectStmt:
    "targetList limitOption{LIMIT_OPTION_DEFAULT|LIMIT_OPTION_COUNT} op{SETOP_NONE|SETOP_UNION} fromClause whereClause valuesLists limitCount sortClause distinctClause lockingClause groupClause havingClause withClause larg rarg all limitOffset",
  SortBy:
    "node sortby_dir{SORTBY_DEFAULT|SORTBY_DESC} sortby_nulls{SORTBY_NULLS_DEFAULT|SORTBY_NULLS_FIRST|SORTBY_NULLS_LAST} location",
  String: "sval",
  SubLink:
    "subLinkType{EXISTS_SUBLINK|EXPR_SUBLINK|ANY_SUBLINK|ARRAY_SUBLINK} subselect testexpr location",
  TriggerTransition: "name isNew isTable",
  TypeCast: "arg typeName location",
  TypeName: "names typemod location arrayBounds typmods setof",
  UpdateStmt: "relation targetList whereClause fromClause returningClause withClause",
  VariableSetStmt: "kind{VAR_SET_VALUE} name args location",
  ViewStmt: "view query options withCheckOption{NO_CHECK_OPTION}",
  WindowDef: "partitionClause orderClause frameOptions location",
  WithClause: "ctes recursive location",
};
// PL/pgSQL: no EXECUTE outside DYNAMIC, no OPEN, ALIAS FOR or `#variable_conflict`, none of which the schema uses.
const PLPGSQL_FORMS = {
  PLpgSQL_condition: "condname",
  PLpgSQL_diag_item: "kind target",
  PLpgSQL_exception: "conditions action",
  PLpgSQL_exception_block: "exc_list",
  PLpgSQL_expr: "query parseMode",
  PLpgSQL_function: "old_varno datums action out_param_varno",
  PLpgSQL_if_elsif: "lineno cond stmts",
  PLpgSQL_raise_option: "opt_type expr",
  PLpgSQL_rec: "refname dno lineno datatype default_val",
  PLpgSQL_recfield: "fieldname recparentno",
  PLpgSQL_row: "refname lineno fields",
  // A row's fields are bare objects.
  "PLpgSQL_row.fields": "name varno",
  PLpgSQL_stmt_assign: "lineno varno expr",
  PLpgSQL_stmt_block: "lineno body exceptions",
  PLpgSQL_stmt_execsql: "lineno sqlstmt into target strict",
  PLpgSQL_stmt_exit: "lineno cond is_exit",
  PLpgSQL_stmt_foreach_a: "lineno varno expr body",
  PLpgSQL_stmt_fori: "lineno var lower upper body",
  PLpgSQL_stmt_fors: "lineno var body query",
  PLpgSQL_stmt_getdiag: "lineno diag_items is_stacked",
  PLpgSQL_stmt_if: "lineno cond then_body elsif_list else_body",
  PLpgSQL_stmt_loop: "lineno body",
  PLpgSQL_stmt_perform: "lineno expr",
  PLpgSQL_stmt_raise: "lineno elog_level message options params",
  PLpgSQL_stmt_return: "lineno expr retvarno",
  PLpgSQL_stmt_return_query: "lineno query",
  PLpgSQL_stmt_while: "lineno cond body",
  PLpgSQL_type: "typname",
  PLpgSQL_var: "refname datatype promise lineno isconst default_val",
};
const grammar = (forms) =>
  new Map(
    Object.entries(forms).map(([kind, fields]) => [
      kind,
      new Map(
        [...fields.matchAll(/(\w+)(?:\{([^}]*)\})?/gu)].map(([, field, values]) => [
          field,
          values ? new Set(values.split("|")) : undefined,
        ]),
      ),
    ]),
  );
const SQL_GRAMMAR = grammar(FORMS);
const PLPGSQL_GRAMMAR = grammar(PLPGSQL_FORMS);
// Typed fields the parser emits without their node wrapper, by `Kind.field` or field.
const BARE = {
  "SelectStmt.larg": "SelectStmt",
  "SelectStmt.rarg": "SelectStmt",
  alias: "Alias",
  argType: "TypeName",
  returnType: "TypeName",
  typeName: "TypeName",
  boolval: "Boolean",
  ival: "Integer",
  sval: "String",
  fval: "Float",
  collClause: "CollateClause",
  format: "JsonFormat",
  infer: "InferClause",
  onConflictClause: "OnConflictClause",
  over: "WindowDef",
  pktable: "RangeVar",
  relation: "RangeVar",
  table: "RangeVar",
  view: "RangeVar",
  returningClause: "ReturningClause",
  withClause: "WithClause",
};
// The statements a file may hold, and those a function body or DO block may.
const FILE_STATEMENTS = new Set([
  "AlterTableStmt",
  "CreateFunctionStmt",
  "CreatePolicyStmt",
  "CreateSchemaStmt",
  "CreateStmt",
  "CreateTrigStmt",
  "DoStmt",
  "GrantStmt",
  "IndexStmt",
  "SelectStmt",
  "VariableSetStmt",
  "ViewStmt",
]);
// The tables with a row per event type (issue 2301). A file may also insert constants there, and
// nothing else: no query, so no read, and no other table.
const EVENT_TYPE_TABLES = new Set(["event_type_uses", "cognitive_event_types"]);
const insertsEventTypes = ({ relation, cols, selectStmt, ...rest }) => {
  const { valuesLists, ...query } = selectStmt?.SelectStmt ?? {};
  return (
    relation.schemaname === "clockgrove" &&
    EVENT_TYPE_TABLES.has(relation.relname) &&
    Boolean(cols && valuesLists) &&
    valuesLists.every(({ List: row }) => row.items.every((value) => value.A_Const)) &&
    Object.keys(rest).every((field) => field === "override") &&
    Object.keys(query).every((field) => field === "limitOption" || field === "op")
  );
};
const BODY_STATEMENTS = new Set([
  "SelectStmt",
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "LockStmt",
  "AlterTableStmt",
  "ReturnStmt",
  // DISCARD PLANS alone: it forgets cached plans, and touches no row, setting or grant.
  "DiscardStmt",
]);
// Built-in functions the schema calls, unqualified or in pg_catalog. A schema function may not take
// one of these names, so an unqualified call always reaches pg_catalog.
const BUILTINS = new Set(
  `array_agg array_append array_fill array_ndims array_position array_remove bool_and bool_or btrim cardinality
  char_length clock_timestamp convert_from convert_to count current_database current_setting date_trunc decode encode extract
  floor format gen_random_uuid generate_series has_database_privilege has_function_privilege hashtext hashtextextended isfinite json_to_recordset
  json_typeof jsonb_agg
  jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array
  jsonb_build_object jsonb_each jsonb_object_agg jsonb_object_keys jsonb_path_exists
  jsonb_populate_record jsonb_set jsonb_strip_nulls jsonb_to_recordset jsonb_typeof left length log
  make_interval max min nextval now octet_length pg_advisory_xact_lock pg_advisory_xact_lock_shared
  pg_current_snapshot pg_current_xact_id pg_get_serial_sequence pg_get_userbyid pg_has_role
  pg_try_advisory_xact_lock pg_try_advisory_xact_lock_shared pg_visible_in_snapshot plainto_tsquery regexp_replace regexp_split_to_array
  repeat replace right round row_number set_config sha256 starts_with statement_timestamp string_agg
  string_to_array strpos substr sum timezone to_char to_jsonb to_regprocedure to_tsvector transaction_timestamp trunc ts_rank
  unnest`.split(/\s+/u),
);
// Functions that run a query given as text or read whole tables by name: never allowed.
const NEVER = new Set(
  `query_to_xml query_to_xmlschema query_to_xml_and_xmlschema table_to_xml table_to_xmlschema
  table_to_xml_and_xmlschema schema_to_xml schema_to_xmlschema schema_to_xml_and_xmlschema
  database_to_xml database_to_xmlschema database_to_xml_and_xmlschema cursor_to_xml
  cursor_to_xmlschema ts_stat ts_rewrite`.split(/\s+/u),
);
assert.deepEqual(
  [...BUILTINS].filter((name) => NEVER.has(name)),
  [],
);
// pgvector's objects, which live in public.
const EXTENSION = new Set(["public.vector_norm", "public.<=>", "public.vector"]);
const OPERATORS = new Set(
  "= <> < <= > >= + - * / % || -> ->> #> #>> ? ?& ?| @> <@ @@ && ~ !~ ~~ !~~ BETWEEN"
    .split(" ")
    .concat("NOT BETWEEN"),
);
// Built-in types; the pseudo-types only as a function's result.
const TYPES = new Set(
  "bool bytea date float8 int2 int4 int8 interval json jsonb name numeric pg_snapshot regclass regconfig text timestamptz tsquery tsvector uuid xid8".split(
    " ",
  ),
);
const RESULT_TYPES = new Set(["record", "trigger", "void"]);
// Built-in functions a FROM may call, by their output columns: `scalar` names its one column after
// the FROM item, `coldeflist` takes its column definition list. unnest's columns depend on its
// argument's element type, so it is listed only where its columns cannot matter.
const FROM_BUILTINS = {
  generate_series: "scalar",
  json_to_recordset: "coldeflist",
  jsonb_array_elements: ["value"],
  jsonb_array_elements_text: ["value"],
  jsonb_each: ["key", "value"],
  jsonb_object_keys: "scalar",
  jsonb_to_recordset: "coldeflist",
  unnest: undefined,
};
// Catalog relations a FROM may read; the check does not list their columns.
const CATALOG_RELATIONS = new Set(
  "pg_class pg_constraint pg_namespace pg_roles pg_settings pg_timezone_names"
    .split(" ")
    .map((name) => `pg_catalog.${name}`),
);
// Settings a file, a function or set_config may set. search_path is '' in a file, and a function's
// starts with pg_catalog and names only schemas db/schema creates. It may end in pg_temp, which is searched
// first when it is not named.
const SETTINGS = new Set([
  "check_function_bodies",
  "default_table_access_method",
  "default_tablespace",
  "search_path",
  "app.journal_command",
  // Issue 270: the moderation retention functions' transaction-local exemption from the shadows',
  // case audit's and sanction journal's no-delete triggers.
  "clockgrove.moderation_retention",
  // Issue 1968: `commit_place_batch` retires expired schedule rows for each act itself, not once a
  // statement as `retire_done_schedules` does.
  "clockgrove.batch_retires_schedules",
  // Issue 1968: `commit_place_batch` (SECURITY INVOKER) installs each of a batch's callers, as
  // `installAuthorization` does for a lone command from the same runtime role, so row security
  // checks what each caller may write, once per caller; and the world owner's ceiling and the graph
  // writer around the batch's writes, as `asWorldOwner` and `writeWorldGraphInTransaction` do.
  "app.tenant_id",
  // Issue 3450: check_caller scopes the read to the verified pair and installs renewal-only guest activity.
  "app.request_id",
  "app.world_id",
  "app.timeline_id",
  "app.space_id",
  "app.guest_activity",
  "app.private_guest_entry",
  "app.principal_id",
  "app.privacy_ceiling",
  "app.caller_kind",
  "app.authentication_method",
  "app.world_step",
  "app.world_step_timeline",
  "application_name",
  "lock_timeout",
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
const scope = () => ({
  reads: [],
  calls: [],
  unread: [],
  forms: [],
  beside: new Set(),
  variables: new Set(),
});
const ours = (range) =>
  range?.relname === TABLE && [undefined, "clockgrove"].includes(range.schemaname);
const qualified = (range) => `${range.schemaname}.${range.relname}`;
// Statements that are query levels: each has its own FROM namespace and WHERE.
const QUERIES = ["SelectStmt", "InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"];
const LOCATIONS = new Set([
  "location",
  "stmt_location",
  "stmt_len",
  "list_start",
  "list_end",
  "rexpr_list_start",
  "rexpr_list_end",
  "arg_location",
]);
const normalized = (tree) =>
  JSON.stringify(tree, (key, value) => (LOCATIONS.has(key) ? undefined : value));
const RULE_TREE = normalized(parseSync(RULE_SQL).stmts[0].stmt);

// The self-test's fail-closed proof alters each parse tree through this hook.
let inject;
const parse = (sql) => {
  const tree = parseSync(sql);
  inject?.(tree);
  return tree;
};
const parsePlpgsql = (sql) => {
  const tree = parsePlPgSQLSync(sql);
  inject?.(tree);
  return tree;
};

// What db/schema defines: relations with their columns, functions by name, schemas. Set per run.
let catalog;
function readCatalog(statements) {
  const relations = new Map();
  const functions = new Map();
  const schemas = new Set();
  const transitions = [];
  // The functions the table's triggers execute.
  const executed = new Set();
  for (const stmt of statements) {
    const [kind] = Object.keys(stmt);
    const node = stmt[kind];
    if (kind === "CreateSchemaStmt") schemas.add(node.schemaname);
    if (kind === "CreateStmt")
      relations.set(qualified(node.relation), {
        columns: new Set((node.tableElts ?? []).map((item) => item.ColumnDef?.colname)),
      });
    if (kind === "ViewStmt") relations.set(qualified(node.view), { query: node.query });
    // A trigger's transition table is a relation its function reads by name, with its table's columns.
    if (kind === "CreateTrigStmt")
      for (const { TriggerTransition: transition } of node.transitionRels ?? [])
        transitions.push([transition.name, qualified(node.relation)]);
    if (kind === "CreateTrigStmt" && ours(node.relation))
      executed.add(names(node.funcname).join("."));
    if (kind === "AlterTableStmt")
      for (const { AlterTableCmd: change } of node.cmds ?? [])
        if (change.subtype === "AT_AddColumn")
          relations.get(qualified(node.relation))?.columns?.add(change.def.ColumnDef.colname);
    if (kind === "CreateFunctionStmt") {
      const name = names(node.funcname).join(".");
      functions.set(name, [...(functions.get(name) ?? []), node]);
    }
  }
  for (const [name, table] of transitions)
    relations.set(`transition.${name}`, {
      columns: new Set([
        ...(relations.get(`transition.${name}`)?.columns ?? []),
        ...(relations.get(table)?.columns ?? []),
      ]),
    });
  return { relations, functions, schemas, executed };
}

/** The type a type name resolves to: `builtin`, `result`, `row` (the table's), `composite`, or undefined. */
function resolveType(type) {
  const parts = names(type.names);
  const base = parts.length === 2 && parts[0] === "pg_catalog" ? parts[1] : parts.join(".");
  if (TYPES.has(base) || EXTENSION.has(base)) return "builtin";
  if (RESULT_TYPES.has(base)) return "result";
  const matches = [...catalog.relations.keys()].filter((name) =>
    parts.length === 1 ? name.endsWith(`.${parts[0]}`) : name === parts.join("."),
  );
  if (!matches.length) return undefined;
  return matches.some((name) => name === `clockgrove.${TABLE}`) ? "row" : "composite";
}

/**
 * Checks `node` against the grammar, pushing one entry per form the check does not accept, by node
 * path. `rowType` allows the table's row type (the rule's GRANT and REVOKE).
 */
function accept(node, at, out, rowType = false) {
  if (Array.isArray(node)) {
    for (const item of node) accept(item, at, out, rowType);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const keys = Object.keys(node);
  if (!keys.length) return;
  if (keys.length !== 1 || !/^[A-Z]/u.test(keys[0])) return out.push(`an unwrapped node at ${at}`);
  form(keys[0], node[keys[0]], at ? `${at}.${keys[0]}` : keys[0], out, rowType);
}

function form(kind, node, at, out, rowType) {
  const fields = SQL_GRAMMAR.get(kind);
  if (!fields) return out.push(`the node ${at}`);
  for (const [field, value] of Object.entries(node)) {
    if (!fields.has(field)) {
      out.push(`the field ${at}.${field}`);
      continue;
    }
    if (fields.get(field) && !fields.get(field).has(value)) {
      out.push(`${at}.${field} ${value}`);
      continue;
    }
    const bare = BARE[`${kind}.${field}`] ?? BARE[field];
    if (bare && value && typeof value === "object" && !Array.isArray(value))
      form(bare, value, `${at}.${field}`, out, rowType);
    else accept(value, `${at}.${field}`, out, rowType);
  }
  if (kind === "FuncCall") {
    const parts = names(node.funcname);
    const name = parts.join(".");
    // A name has at most a schema: PostgreSQL reads a third part as a database.
    const known =
      parts.length === 1
        ? BUILTINS.has(name)
        : parts.length === 2 &&
          (parts[0] === "pg_catalog"
            ? BUILTINS.has(parts[1])
            : EXTENSION.has(name) || catalog.functions.has(name));
    if (!known || NEVER.has(parts.at(-1))) out.push(`the function ${name} at ${at}`);
    if (parts.at(-1) === "set_config") {
      const [setting, value] = node.args ?? [];
      if (
        !SETTINGS.has(constant(setting)) ||
        (constant(setting) === "search_path" && constant(value) !== "")
      )
        out.push(`set_config of ${constant(setting) ?? "a computed setting"} at ${at}`);
    }
  }
  if (kind === "A_Expr") {
    const parts = names(node.name);
    const operator = parts.join(".");
    const known =
      parts.length === 1
        ? OPERATORS.has(operator)
        : parts[0] === "pg_catalog"
          ? OPERATORS.has(parts[1])
          : EXTENSION.has(operator);
    if (!known) out.push(`the operator ${operator} at ${at}`);
  }
  if (kind === "TypeName") {
    const resolved = resolveType(node);
    const name = names(node.names).join(".");
    if (!resolved || (resolved === "result" && !at.endsWith(".returnType")))
      out.push(`the type ${name} at ${at}`);
    if (resolved === "row" && !rowType) out.push(`the table's row type at ${at}`);
  }
  if (kind === "RangeFunction") {
    const [call] = node.functions?.[0]?.List?.items ?? [];
    const shape = fromFunction(call);
    if (shape === null) out.push(`the FROM function ${names(call?.FuncCall?.funcname).join(".")}`);
    if (node.coldeflist && shape !== "coldeflist") out.push(`a column definition list at ${at}`);
  }
  if (kind === "VariableSetStmt") {
    const values = (node.args ?? []).map(constant);
    const schemas = [...catalog.schemas];
    // Ordered journal suffix scans disable the planner's explicit sort only
    // inside a function. Keep session settings and set_config closed.
    const orderedScan =
      at === "CreateFunctionStmt.options.DefElem.arg.VariableSetStmt" &&
      node.name === "enable_sort" &&
      values.length === 1 &&
      values[0] === "off";
    if (!orderedScan && !SETTINGS.has(node.name)) out.push(`the setting ${node.name} at ${at}`);
    // Each schema is a string constant: a number would read as the empty path.
    else if (node.name === "search_path" && !(node.args ?? []).every((arg) => arg.A_Const?.sval))
      out.push(`a search_path that is not a list of names at ${at}`);
    else if (
      node.name === "search_path" &&
      !(
        values.join() === "" ||
        (values[0] === "pg_catalog" &&
          values
            .slice(1, values.at(-1) === "pg_temp" ? -1 : undefined)
            .every((schema) => schemas.includes(schema)))
      )
    )
      out.push(`search_path ${values.join(", ")} at ${at}`);
  }
}

/** The PL/pgSQL grammar: each PLpgSQL_ node's kind and fields. Its SQL texts are read as SQL. */
function acceptPlpgsql(node, at, out) {
  if (Array.isArray(node)) {
    for (const item of node) acceptPlpgsql(item, at, out);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [kind, value] of Object.entries(node)) {
    if (kind === "plpgsql_funcs") {
      acceptPlpgsql(value, at, out);
      continue;
    }
    const fields = PLPGSQL_GRAMMAR.get(kind);
    if (!fields) {
      out.push(`the node ${at}.${kind}`);
      continue;
    }
    for (const [field, inner] of Object.entries(value ?? {})) {
      const bare = PLPGSQL_GRAMMAR.get(`${kind}.${field}`);
      if (!fields.has(field)) out.push(`the field ${at}.${kind}.${field}`);
      else if (bare) {
        for (const key of (inner ?? []).flatMap(Object.keys))
          if (!bare.has(key)) out.push(`the field ${at}.${kind}.${field}.${key}`);
      } else acceptPlpgsql(inner, `${at}.${kind}.${field}`, out);
    }
  }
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
  const { agg_order, agg_filter, agg_star, agg_distinct, over } = call;
  if (agg_order || agg_filter || agg_star || agg_distinct || over) return undefined;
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
 * A FROM function's output: `{ scalar, columns }` (`scalar` names one more column after the FROM
 * item), `coldeflist`, undefined when the check cannot name its columns, or null when a FROM may not
 * call it. A schema function names its `RETURNS TABLE` columns, or one scalar column, or the columns
 * of the table whose row type it returns; overloads count together.
 */
function fromFunction(call) {
  const parts = names(call?.FuncCall?.funcname);
  const name = parts.join(".");
  if (parts.length === 1 || parts[0] === "pg_catalog") {
    const builtin = parts.at(-1);
    if (!Object.hasOwn(FROM_BUILTINS, builtin)) return null;
    const shape = FROM_BUILTINS[builtin];
    if (shape === "scalar") return { scalar: true, columns: [] };
    return Array.isArray(shape) ? { scalar: false, columns: shape } : shape;
  }
  const overloads = catalog.functions.get(name);
  if (!overloads) return null;
  const output = { scalar: false, columns: [] };
  for (const definition of overloads) {
    const table = (definition.parameters ?? [])
      .map((item) => item.FunctionParameter)
      .filter((parameter) => parameter.mode === "FUNC_PARAM_TABLE");
    if (table.length) output.columns.push(...table.map((parameter) => parameter.name));
    else if (resolveType(definition.returnType) === "builtin") output.scalar = true;
    else {
      const relation = catalog.relations.get(names(definition.returnType.names).join("."));
      if (!relation?.columns) return undefined;
      output.columns.push(...relation.columns);
    }
  }
  return output;
}

/** The columns of a relation a FROM names, a common table expression first, or undefined. */
function relationColumns(range, levels) {
  if (range.schemaname === undefined)
    for (const [depth, level] of levels.entries()) {
      const cte = level.ctes.find((entry) => entry.CommonTableExpr.ctename === range.relname);
      if (cte) return cteColumns(cte.CommonTableExpr, levels.slice(depth));
    }
  const matches = [...catalog.relations.entries()].filter(([name]) =>
    range.schemaname === undefined ? name.endsWith(`.${range.relname}`) : name === qualified(range),
  );
  if (!matches.length) return undefined;
  const columns = new Set();
  for (const [, relation] of matches) {
    const listed = relation.columns ?? queryColumns(relation.query, []);
    if (!listed) return undefined;
    for (const column of listed) columns.add(column);
  }
  return [...columns];
}

/** True when a range names a relation db/schema defines. */
const inSchema = (range) =>
  [...catalog.relations.keys()].some((name) =>
    range.schemaname === undefined ? name.endsWith(`.${range.relname}`) : name === qualified(range),
  );

/** True when a FROM range names a relation db/schema defines or a common table expression in scope. */
function knownRelation(range, levels) {
  if (CATALOG_RELATIONS.has(`${range.schemaname ?? "pg_catalog"}.${range.relname}`)) return true;
  if (
    range.schemaname === undefined &&
    levels.some((level) => level.ctes.some((cte) => cte.CommonTableExpr.ctename === range.relname))
  )
    return true;
  return inSchema(range);
}

// Common table expressions whose columns are being listed: a reference back to one fails.
const listing = new Set();
function cteColumns(cte, levels) {
  if (listing.has(cte)) return undefined;
  listing.add(cte);
  try {
    // A column list renames the query's leading columns: both sets of names count, a superset.
    const columns = queryColumns(cte.ctequery, levels);
    return columns && [...columns, ...names(cte.aliascolnames)];
  } finally {
    listing.delete(cte);
  }
}

/**
 * The output column names of a query, in order, as PostgreSQL names them, or undefined when the check
 * cannot list them. A set operation takes its leftmost branch's names; the query's own WITH is in
 * scope of its targets.
 */
function queryColumns(node, levels) {
  const [kind] = Object.keys(node);
  const type = QUERIES.includes(kind) ? kind : "SelectStmt";
  const statement = QUERIES.includes(kind) ? node[kind] : node;
  const inner = [{ items: [], joins: [], ctes: statement.withClause?.ctes ?? [] }, ...levels];
  if (statement.larg) return queryColumns(statement.larg, inner);
  if (statement.valuesLists)
    return statement.valuesLists[0].List.items.map((_, index) => `column${index + 1}`);
  // A SELECT names its target list; INSERT, UPDATE and DELETE name only their RETURNING list.
  const targets = type === "SelectStmt" ? statement.targetList : statement.returningClause?.exprs;
  const columns = [];
  for (const { ResTarget: target } of targets ?? []) {
    if (target.name) {
      columns.push(target.name);
      continue;
    }
    const star = starColumns(target.val, statement, inner);
    if (star === undefined) return undefined;
    if (star) {
      columns.push(...star);
      continue;
    }
    const figured = figure(target.val, inner);
    if (!figured) return undefined;
    columns.push(figured.strength ? figured.name : "?column?");
  }
  return columns;
}

/**
 * The columns a `*` or `item.*` target expands to, null for any other target, undefined when the
 * check cannot list them. An item's renamed columns count with its own, a superset.
 */
function starColumns(value, statement, levels) {
  const fields = value.ColumnRef?.fields;
  if (value.A_Indirection?.indirection?.some((item) => item.A_Star)) return undefined;
  if (!fields?.at(-1)?.A_Star) return null;
  const level = fromItems([...(statement.fromClause ?? []), ...(statement.usingClause ?? [])], [], {
    items: [],
    joins: [],
  });
  if (statement.relation) level.items.push({ node: { RangeVar: statement.relation }, joins: [] });
  const owner = fields.length === 2 ? fields[0].String?.sval : undefined;
  if (fields.length > 2 || (fields.length === 2 && owner === undefined)) return undefined;
  const columns = new Set();
  const items = owner
    ? level.items.filter(
        ({ node, joins }) =>
          refname(node) === owner || joins.some(({ join }) => join.alias?.aliasname === owner),
      )
    : level.items;
  if (owner && !items.length) return undefined;
  for (const join of level.joins)
    if (!owner || join.alias?.aliasname === owner)
      for (const name of names(join.alias?.colnames)) columns.add(name);
  for (const { node } of items) {
    const listed = outputs(node, levels);
    if (!listed) return undefined;
    for (const name of listed) columns.add(name);
  }
  return [...columns];
}

/** True when a target is a `*` or an `item.*`: it expands to its source's columns. */
const expands = (value) => Boolean(value?.ColumnRef?.fields?.at(-1)?.A_Star);
/** A query's first target, through set operations (its leftmost branch names its columns). */
const firstTarget = (query) => {
  const statement = query?.SelectStmt ?? query;
  return statement?.larg ? firstTarget(statement.larg) : statement?.targetList?.[0]?.ResTarget;
};

// SQL value functions by the name PostgreSQL gives their column.
const VALUE_FUNCTIONS = { SVFOP_CURRENT_USER: "current_user" };
// Expressions PostgreSQL leaves unnamed (`?column?`).
const UNNAMED = new Set([
  "A_Const",
  "A_Expr",
  "BoolExpr",
  "NullTest",
  "BooleanTest",
  "ParamRef",
  "JsonIsPredicate",
]);

/**
 * The name PostgreSQL gives an unnamed output expression, with its strength (parse_target.c,
 * FigureColnameInternal: 2 a name, 1 a type's or `case`, 0 `?column?`), or undefined when the check
 * cannot tell.
 */
function figure(value, levels) {
  if (!value) return { strength: 0 };
  const [kind] = Object.keys(value);
  const node = value[kind];
  const named = (name) => ({ name, strength: 2 });
  if (kind === "ColumnRef") {
    const field = node.fields.filter((item) => item.String).at(-1);
    return field ? named(field.String.sval) : { strength: 0 };
  }
  if (kind === "A_Indirection") {
    const field = node.indirection.filter((item) => item.String).at(-1);
    return field ? named(field.String.sval) : figure(node.arg, levels);
  }
  if (kind === "FuncCall") return named(names(node.funcname).at(-1));
  if (kind === "A_Expr" && node.kind === "AEXPR_NULLIF") return named("nullif");
  if (kind === "TypeCast") {
    const inner = figure(node.arg, levels);
    if (!inner || inner.strength > 1) return inner;
    return { name: names(node.typeName.names).at(-1), strength: 1 };
  }
  if (kind === "CollateClause") return figure(node.arg, levels);
  if (kind === "SubLink") {
    if (node.subLinkType === "EXISTS_SUBLINK") return named("exists");
    if (node.subLinkType === "ARRAY_SUBLINK") return named("array");
    if (node.subLinkType !== "EXPR_SUBLINK") return { strength: 0 };
    // A scalar subquery takes its first output column's name, `?column?` included. Behind a `*`
    // that is its source's first column, renamed by any alias column list: the check does not say.
    if (expands(firstTarget(node.subselect)?.val)) return undefined;
    const [first] = queryColumns(node.subselect, levels) ?? [];
    return first === undefined ? undefined : named(first);
  }
  if (kind === "CaseExpr") {
    const fallback = figure(node.defresult, levels);
    if (!fallback || fallback.strength > 1) return fallback;
    return { name: "case", strength: 1 };
  }
  if (kind === "MinMaxExpr") return named(node.op === "IS_GREATEST" ? "greatest" : "least");
  if (kind === "A_ArrayExpr") return named("array");
  if (kind === "RowExpr") return named("row");
  if (kind === "CoalesceExpr") return named("coalesce");
  if (kind === "SQLValueFunction")
    return VALUE_FUNCTIONS[node.op] ? named(VALUE_FUNCTIONS[node.op]) : undefined;
  return UNNAMED.has(kind) ? { strength: 0 } : undefined;
}

/**
 * The names of a FROM item's output columns, or undefined when the check cannot list them: a
 * relation's columns, a subquery's or common table expression's, or a FROM function's. Null for an
 * item with an alias column list, which the check refuses to list.
 */
function outputs(node, levels) {
  const [kind] = Object.keys(node);
  const item = node[kind];
  // An alias column list renames the item's leading columns: the check does not say which.
  if (item.alias?.colnames) return null;
  let columns;
  if (kind === "RangeVar") columns = relationColumns(item, levels);
  else if (kind === "RangeSubselect") columns = queryColumns(item.subquery, levels);
  else if (kind === "RangeFunction") {
    const shape = fromFunction(item.functions?.[0]?.List?.items?.[0]);
    if (shape === "coldeflist")
      columns = (item.coldeflist ?? []).map((column) => column.ColumnDef.colname);
    else if (shape) columns = [...shape.columns, ...(shape.scalar ? [refname(node)] : [])];
    if (columns && item.ordinality) columns = [...columns, "ordinality"];
  }
  return columns && new Set(columns);
}

/** True when `node` holds an unqualified range named in `relations`. */
function ranges(node, relations) {
  if (Array.isArray(node)) return node.some((item) => ranges(item, relations));
  if (node === null || typeof node !== "object") return false;
  if (typeof node.relname === "string" && node.schemaname === undefined)
    if (relations.has(node.relname)) return true;
  return Object.values(node).some((value) => ranges(value, relations));
}

/**
 * The forms refused in a statement that reads the table, because the check would have to model how
 * PostgreSQL names or scopes them to tell what a read's name stands for (PR 1269's third review):
 * a scalar subquery whose first output is a `*`, which takes its name from its source's column
 * names; a common table expression name used twice, where the inner hides the outer; a
 * non-recursive common table expression that names itself or a later sibling, which PostgreSQL
 * resolves outside its WITH.
 */
function guard(node, out, seen = new Set()) {
  if (Array.isArray(node)) {
    for (const item of node) guard(item, out, seen);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const link = node.SubLink;
  if (link?.subLinkType === "EXPR_SUBLINK" && expands(firstTarget(link.subselect)?.val))
    out.push("a scalar subquery whose first output is a `*`, in a statement that reads the table");
  const ctes = (node.withClause?.ctes ?? []).map((item) => item.CommonTableExpr);
  for (const [index, cte] of ctes.entries()) {
    if (seen.has(cte.ctename))
      out.push(
        `the common table expression name ${cte.ctename} used twice, in a statement that reads the table`,
      );
    seen.add(cte.ctename);
    const later = new Set(ctes.slice(index).map((sibling) => sibling.ctename));
    if (!node.withClause.recursive && ranges(cte.ctequery, later))
      out.push(
        `the non-recursive common table expression ${cte.ctename} naming itself or a later sibling, in a statement that reads the table`,
      );
  }
  for (const value of Object.values(node)) guard(value, out, seen);
}

/**
 * The calls a read's own WHERE, JOIN … ON or policy expression makes, at any depth, other than the
 * rule and the BESIDE functions: PostgreSQL may run one on a row before the rule refuses the row.
 */
function besideCalls(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) besideCalls(item, found);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const parts = names(node.FuncCall?.funcname);
  const name = (parts[0] === "pg_catalog" ? parts.slice(1) : parts).join(".");
  if (node.FuncCall && parts.at(-1) !== "membership_in_force") {
    if (catalog.beside.has(name)) found.beside.add(name);
    else
      found.forms.push(
        `a call of ${name} in the WHERE, ON or policy expression of a read of the table: only the rule and the BESIDE functions may run there`,
      );
  }
  for (const value of Object.values(node)) besideCalls(value, found);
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
      if (columns === null) return `a FROM item in scope of ${alias} has an alias column list`;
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
    if (join.jointype === "JOIN_INNER" || (join.jointype === "JOIN_LEFT" && side === "rarg"))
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
  const inner = [level, ...levels];
  for (const item of level.items) {
    const range = item.node.RangeVar;
    if (ours(range)) {
      found.reads.push(verdict(item, level, inner, found));
      continue;
    }
    // A statement writes only db/schema's relations: never a catalog, which every `pg_` name may be.
    if (range && item.target && (!inSchema(range) || range.relname.startsWith("pg_")))
      found.unread.push(
        `the ${kind} target ${range.schemaname ?? ""}.${range.relname}, which db/schema does not define`,
      );
    if (range && !item.target && !knownRelation(range, inner))
      found.unread.push(
        `the relation ${range.schemaname ?? ""}.${range.relname}, which db/schema does not define`,
      );
    walk(item.node, found, inner);
  }
  if (level.items.some((item) => ours(item.node.RangeVar)))
    besideCalls([level.where, ...level.joins.map((join) => join.quals)], found);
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
    .filter(({ mode }) => mode !== "FUNC_PARAM_TABLE");
  return `${names(node.funcname).join(".")}(${inputs.map(({ argType }) => typeName(argType)).join(",")})`;
}

/**
 * Walks a SQL parse tree into `reads` (a verdict per range over the table), `calls` (each call of the
 * rule) and `unread` (what the check cannot read: a string naming the table, a relation db/schema
 * does not define). Column references, type names and regclass constants may name the table: they
 * read no rows. `levels` are the enclosing query levels, innermost first.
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
  for (const [key, value] of Object.entries(node)) if (!TYPED.has(key)) walk(value, found, levels);
}

/** Reads body statements: each must be one a body may hold, in the grammar. */
function readStatements(statements, found) {
  for (const { stmt } of statements) {
    const [kind] = Object.keys(stmt);
    if (!BODY_STATEMENTS.has(kind)) found.forms.push(`a ${kind} in a body`);
    accept(stmt, "body", found.forms);
    const reads = found.reads.length;
    walk(stmt, found);
    if (found.reads.length > reads) guard(stmt, found.forms);
  }
}

/** The reads, calls and unread mentions of one PL/pgSQL SQL text, parsed as `mode`. */
function walkSql(sql, found, mode = STATEMENT) {
  if (mode === STATEMENT) return readStatements(parse(sql).stmts, found);
  if (mode === EXPRESSION) return readStatements(parse(`SELECT ${sql}`).stmts, found);
  // An assignment: the target (with any subscripts) and the value are both read, as expressions.
  const bytes = Buffer.from(sql);
  let depth = 0;
  const split = scanSync(sql).tokens.find((token) => {
    if (["(", "["].includes(token.text)) depth += 1;
    else if ([")", "]"].includes(token.text)) depth -= 1;
    return depth === 0 && [":=", "="].includes(token.text);
  });
  if (!split) throw new Error(`unreadable assignment: ${sql}`);
  readStatements(parse(`SELECT ${bytes.subarray(0, split.start).toString()}`).stmts, found);
  readStatements(parse(`SELECT ${bytes.subarray(split.end).toString()}`).stmts, found);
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
  for (const value of Object.values(node)) walkPlpgsql(value, found);
}

/** Reads a compiled PL/pgSQL body: its grammar, its variables and its SQL. */
function readPlpgsql(tree, found) {
  // libpg_query compiles only a body whose language it recognises, and returns none else.
  if (tree.plpgsql_funcs?.length !== 1 || !tree.plpgsql_funcs[0].PLpgSQL_function.action)
    throw new Error("PostgreSQL's PL/pgSQL parser returned no function body");
  acceptPlpgsql(tree, "plpgsql", found.forms);
  // A PL/pgSQL variable may win over a range of the same name (variable_conflict).
  for (const datum of tree.plpgsql_funcs[0].PLpgSQL_function.datums ?? [])
    for (const value of Object.values(datum))
      if (typeof value.refname === "string") found.variables.add(value.refname);
  walkPlpgsql(tree, found);
}

/** True when `node` holds a node of `kind` at any depth. */
function holds(node, kind) {
  if (Array.isArray(node)) return node.some((item) => holds(item, kind));
  if (node === null || typeof node !== "object") return false;
  return Object.hasOwn(node, kind) || Object.values(node).some((value) => holds(value, kind));
}

// The statements that define a table: its columns, constraints, indexes and triggers.
const TABLE_STATEMENTS = new Set(["CreateStmt", "AlterTableStmt", "IndexStmt", "CreateTrigStmt"]);
/** The digest PINNED lists a statement by: its parse tree's, locations aside. */
const pin = (stmt) => createHash("sha256").update(normalized(stmt)).digest("hex").slice(0, 32);

/** Why a statement of another relation that names the table is refused, if it is. */
function definitionProblem(kind, node) {
  if (kind === "AlterTableStmt") {
    const refused = node.cmds
      .map(({ AlterTableCmd: change }) => change.subtype)
      .filter((subtype) => !TABLE_CHANGES.has(subtype));
    return refused.length ? `ALTER TABLE ${refused.join(", ")} can expose its rows` : undefined;
  }
  if (kind === "CreateStmt") return undefined;
  if (kind === "GrantStmt")
    return node.is_grant &&
      node.objtype === "OBJECT_TABLE" &&
      node.grantees?.some(({ RoleSpec: role }) => role?.roletype === "ROLESPEC_PUBLIC")
      ? "a grant on a table to PUBLIC gives every role its rows the policies admit"
      : undefined;
  if (kind === "IndexStmt") return undefined;
  return `the check cannot read this ${kind}`;
}

/** One problem per membership read the check cannot prove applies the rule, or cannot read. */
export function membershipProblems(
  files,
  allowed = ALLOWED,
  bans = BANS,
  pinned = PINNED,
  beside = BESIDE,
  dynamic = DYNAMIC,
) {
  const problems = [];
  const used = new Set();
  let definitions = 0;
  const security = { AT_EnableRowSecurity: 0, AT_ForceRowSecurity: 0 };
  const definedAt = new Map();
  const parsed = [];
  for (const [file, sql] of files) {
    try {
      parsed.push([file, sql, parse(sql).stmts]);
    } catch (error) {
      problems.push(`${file}: PostgreSQL's parser refuses the file: ${error.message}`);
    }
  }
  catalog = readCatalog(parsed.flatMap(([, , statements]) => statements.map(({ stmt }) => stmt)));
  catalog.beside = beside;
  for (const [file, sql, statements] of parsed) {
    const bytes = Buffer.from(sql);
    for (const { stmt, stmt_location: start = 0, stmt_len: length } of statements) {
      const text = bytes.subarray(start, length ? start + length : undefined).toString();
      const lead = text.match(/^(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)*/u)[0];
      const line =
        bytes.subarray(0, start).toString().split("\n").length + lead.split("\n").length - 1;
      const at = `${file}:${line}`;
      const kind = Object.keys(stmt)[0];
      const node = stmt[kind];
      const snippet = `${text.slice(lead.length).replace(/\s+/gu, " ").slice(0, 60)}…`;
      if (!FILE_STATEMENTS.has(kind) && !(kind === "InsertStmt" && insertsEventTypes(node))) {
        problems.push(`${at}: the check does not accept a ${kind}: ${snippet}`);
        continue;
      }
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
      // An unqualified call reaches pg_catalog only while no schema function takes a built-in's name.
      if (kind === "CreateFunctionStmt" && BUILTINS.has(names(node.funcname).at(-1)))
        problems.push(
          `${at}: ${defined} takes the name of a built-in function the schema calls unqualified`,
        );
      // A function that may run beside the rule writes nothing: PostgreSQL holds it to that.
      if (kind === "CreateFunctionStmt" && beside.has(names(node.funcname).join("."))) {
        const volatility = node.options?.find((item) => item.DefElem?.defname === "volatility");
        if (!["stable", "immutable"].includes(volatility?.DefElem.arg.String.sval))
          problems.push(
            `${at}: ${defined} is a BESIDE function, so it must be STABLE or IMMUTABLE`,
          );
      }
      if (kind === "CreateFunctionStmt" && names(node.funcname).join(".") === RULE) {
        definitions += 1;
        if (normalized(stmt) !== RULE_TREE)
          problems.push(
            `${at}: ${RULE} differs from RULE_SQL in scripts/check-membership-in-force.mjs; change both, under review`,
          );
        continue;
      }
      if (kind === "CreateFunctionStmt" && names(node.funcname).at(-1) === "membership_in_force") {
        problems.push(
          `${at}: only ${RULE} may be named membership_in_force; another could stand in for it through search_path`,
        );
        continue;
      }
      if (kind === "CreateFunctionStmt" && dynamic.has(defined)) {
        const digest = pin(stmt);
        used.add(`dynamic ${defined}`);
        if (digest !== dynamic.get(defined))
          problems.push(
            `${at}: ${defined} puts SQL together and is not the reviewed one; review it and list its digest ${digest} in DYNAMIC (scripts/check-membership-in-force.mjs)`,
          );
        if (MENTION.test(text))
          problems.push(
            `${at}: ${defined} puts SQL together, so it may not name world_memberships`,
          );
        continue;
      }
      const label =
        kind === "CreateFunctionStmt"
          ? signature(node)
          : kind === "CreatePolicyStmt"
            ? `${node.policy_name} ON ${node.table.schemaname ? `${node.table.schemaname}.` : ""}${node.table.relname}`
            : kind;
      const forms = [];
      accept(stmt, "", forms, kind === "GrantStmt");
      // PostgreSQL allows no subquery in a column default, a constraint, an index or a trigger's WHEN.
      if (TABLE_STATEMENTS.has(kind) && holds(node, "SubLink"))
        forms.push("a subquery in a table, index or trigger definition");
      for (const issue of new Set(forms))
        problems.push(`${at}: ${label}: the check does not accept ${issue}`);
      // The table's own definition, its triggers and the functions they execute are the reviewed ones.
      const onTable = TABLE_STATEMENTS.has(kind) && ours(node.relation);
      if (
        onTable ||
        (kind === "CreateFunctionStmt" && catalog.executed.has(names(node.funcname).join(".")))
      ) {
        const digest = pin(stmt);
        if (!pinned.has(digest))
          problems.push(
            `${at}: a statement that defines world_memberships, its trigger or its trigger's function is not the reviewed one; review it and list its digest ${digest} in PINNED (scripts/check-membership-in-force.mjs): ${snippet}`,
          );
        else if (used.has(digest))
          problems.push(`${at}: PINNED statement ${digest} appears again: ${snippet}`);
        used.add(digest);
      }
      if (
        onTable &&
        kind === "CreateTrigStmt" &&
        !catalog.functions.has(names(node.funcname).join("."))
      )
        problems.push(
          `${at}: a trigger on world_memberships executes ${names(node.funcname).join(".")}, which db/schema does not define`,
        );
      if (onTable && kind === "AlterTableStmt")
        for (const { AlterTableCmd: change } of node.cmds)
          if (Object.hasOwn(security, change.subtype)) security[change.subtype] += 1;
      // Each scope is one function body, DO block or policy expression; the rule applies within it.
      const scopes = [];
      if (kind === "DoStmt") {
        const found = scope();
        const option = (key) => node.args?.find((item) => item.DefElem.defname === key);
        const body = option("as")?.DefElem.arg.String.sval ?? "";
        const language = option("language")?.DefElem.arg.String.sval ?? "plpgsql";
        let tag = "$do$";
        while (body.includes(tag)) tag = `$${tag.slice(1, -1)}x$`;
        try {
          if (language.toLowerCase() !== "plpgsql") found.unread.push(`a DO block in ${language}`);
          else
            readPlpgsql(
              parsePlpgsql(
                `CREATE FUNCTION pg_temp.do_block() RETURNS void LANGUAGE plpgsql AS ${tag}${body}${tag};`,
              ),
              found,
            );
        } catch (error) {
          problems.push(`${at}: the check cannot parse a DO block: ${error.message}`);
          continue;
        }
        scopes.push(["DO block", found]);
      } else if (kind !== "CreateFunctionStmt" && kind !== "CreatePolicyStmt") {
        const problem =
          !onTable && MENTION.test(JSON.stringify(node)) && definitionProblem(kind, node);
        if (problem)
          problems.push(
            `${at}: ${problem}; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ${snippet}`,
          );
        continue;
      } else if (kind === "CreatePolicyStmt") {
        const table = node.table;
        const own = ours(table);
        if (own && !node.qual && node.cmd_name !== "insert")
          problems.push(
            `${at}: ${label} admits reads of world_memberships without a USING expression`,
          );
        for (const [clause, expression] of [
          ["USING", node.qual],
          ["WITH CHECK", node.with_check],
        ]) {
          if (!expression) continue;
          // The policy's table is the expression's one FROM item; the expression is its WHERE.
          const found = scope();
          const level = { items: [{ node: { RangeVar: table }, joins: [] }], joins: [], ctes: [] };
          level.where = expression;
          if (own) found.reads.push(verdict(level.items[0], level, [level], found));
          if (own) besideCalls(expression, found);
          walk(expression, found, [level]);
          if (found.reads.length) guard(expression, found.forms);
          scopes.push([`${label} (${clause})`, found]);
        }
      } else {
        const found = scope();
        const option = (key) => node.options?.find((item) => item.DefElem?.defname === key);
        const language = (option("language")?.DefElem.arg.String.sval ?? "sql").toLowerCase();
        const body = names(option("as")?.DefElem.arg.List.items).join("\n");
        walk([node.parameters ?? [], node.sql_body ?? []], found);
        // A SQL-standard body holds only statements a body may hold.
        const unwrap = (item) => (item.List ? item.List.items.flatMap(unwrap) : [item]);
        for (const item of [node.sql_body ?? []].flat().flatMap(unwrap)) {
          if (!BODY_STATEMENTS.has(Object.keys(item)[0]))
            found.forms.push(`a ${Object.keys(item)[0]} in a body`);
          if (found.reads.length) guard(item, found.forms);
        }
        try {
          if (option("as") && language === "sql") readStatements(parse(body).stmts, found);
          else if (option("as") && language === "plpgsql")
            readPlpgsql(parsePlpgsql(`${text};`), found);
          else if (option("as")) found.unread.push(`a body in ${language}`);
        } catch (error) {
          problems.push(`${at}: ${label}: the check cannot parse its body: ${error.message}`);
          continue;
        }
        scopes.push([label, found]);
      }
      for (const [scopeLabel, found] of scopes) {
        for (const name of found.beside) used.add(`beside ${name}`);
        for (const issue of new Set(found.forms))
          problems.push(`${at}: ${scopeLabel}: the check does not accept ${issue}`);
        for (const mention of new Set(found.unread))
          problems.push(`${at}: ${scopeLabel}: the check cannot read ${mention.slice(0, 80)}`);
        const references = new Map();
        for (const read of found.reads)
          references.set(read.alias, [...(references.get(read.alias) ?? []), read]);
        for (const call of found.calls) {
          if (call.plain) continue;
          const key = `${label}:${call.alias}`;
          if (call.qualified && bans.has(key)) used.add(key);
          else
            problems.push(
              `${at}: ${scopeLabel} calls ${call.qualified ? RULE : "an unqualified or other membership_in_force"}(${call.alias}, …), which can admit bans, outside the sites listed for it`,
            );
        }
        for (const [alias, reads] of references) {
          const key = `${label}:${alias}`;
          const count = reads.length;
          let exempt = 0;
          // Only a function's read may be allowed: a policy decides reads of the whole table.
          if (kind === "CreateFunctionStmt" && allowed.has(key)) {
            used.add(key);
            exempt = 1;
            if (count !== 1)
              problems.push(
                `${at}: allowlist entry ${key} must match exactly one read; ${scopeLabel} has ${count}`,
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
              `${at}: ${scopeLabel} reads world_memberships as ${alias} ${count - exempt} time(s), but ${RULE}(${alias}) filters ${count - unfiltered.length}: ${[...new Set(why)].join("; ")}`,
            );
          }
        }
      }
    }
  }
  if (definitions !== 1)
    problems.push(`${RULE} is defined ${definitions} times in db/schema; expected once`);
  // With row security off or unforced, the reader's grant reads every row and the policy is inert.
  if (security.AT_EnableRowSecurity !== 1 || security.AT_ForceRowSecurity !== 1)
    problems.push(
      `db/schema must ENABLE and FORCE ROW LEVEL SECURITY on ${TABLE} once each; it enables it ${security.AT_EnableRowSecurity} time(s) and forces it ${security.AT_ForceRowSecurity}`,
    );
  for (const key of [...allowed.keys(), ...bans.keys()])
    if (!used.has(key)) problems.push(`stale membership allowlist entry (matches no read): ${key}`);
  for (const name of beside)
    if (!used.has(`beside ${name}`))
      problems.push(`stale BESIDE entry (no read's WHERE, ON or policy calls it): ${name}`);
  for (const name of dynamic.keys())
    if (!used.has(`dynamic ${name}`))
      problems.push(`stale DYNAMIC function (not in db/schema): ${name}`);
  for (const [digest, what] of pinned)
    if (!used.has(digest)) problems.push(`PINNED statement ${digest} is not in db/schema: ${what}`);
  return problems;
}
export async function checkMembershipInForce(root) {
  const reads = (name, body, language = "sql", argument = "") =>
    `CREATE FUNCTION clockgrove.${name}(${argument}) RETURNS boolean LANGUAGE ${language} AS $$ ${body} $$;`;
  const WM = "clockgrove.world_memberships";
  const R = RULE;
  const read = (alias = "m") => `LATERAL (SELECT FROM ${WM} ${alias} WHERE ${R}(${alias})) l`;
  const beside = (from, alias) => `SELECT EXISTS (SELECT FROM ${from}, ${read(alias)})`;
  // One in-force row, as a column named `name`: what a read's name must never reach.
  const row = (name) => `SELECT w AS ${name} FROM ${WM} w WHERE ${R}(w) LIMIT 1`;
  const pinOf = (sql) => pin(parseSync(sql).stmts[0].stmt);
  // Negative control, one statement a line: each shape below is refused, with its line; the applied
  // rule, a %ROWTYPE, comments, an allowed alias, bans at a listed site, a regclass constant and
  // statements that only name the table pass; a whole-function allowlist entry is stale. Lines 1–3
  // are the rule and two tables. From line 27 on are the shapes issue 1253's review found passing;
  // from line 51, the shapes of issue 1262, where the rule does not filter its own read (line 51, the
  // rule in JOIN … ON, passes); from line 66, those of issue 1269's first review; from line 79, those
  // of its second review and the grammar's own controls (line 79 passes); from line 108, those of
  // its third review, where the check refuses what it would have to model (lines 108 to 110, the
  // table's pinned row security and its trigger's pinned function, pass, and so do a table at line
  // 131 and a BESIDE call at line 136); from line 139, one line per rule the third review reverted
  // without failing this control (line 139 passes).
  const lines = [
    RULE_SQL,
    `CREATE TABLE ${WM} (tenant_id text, world_id text, principal_id text, committed_at timestamptz, revoked_at timestamptz, banned_at timestamptz);`,
    "CREATE TABLE clockgrove.worlds (world_id text);",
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
    // Issue 1269's second review, and the grammar: names exactly as PostgreSQL gives them, FROM
    // functions, the rule's own body, triggers, owners, renames, settings and unknown forms.
    reads(
      "ok",
      beside(
        "(SELECT (SELECT 1) AS z, (SELECT w.principal_id FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w))) s",
      ),
    ),
    "CREATE FUNCTION clockgrove.poly(x anyelement) RETURNS TABLE (m anyelement, k int) LANGUAGE sql AS $$ SELECT x, 1 $$;",
    reads(
      "n1",
      beside(
        "clockgrove.poly((SELECT w FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w) LIMIT 1)) f",
      ),
    ),
    reads("fb", beside("jsonb_populate_record(NULL::clockgrove.worlds, '{}') r")),
    reads("u2", beside("unnest(ARRAY['a']) u")),
    reads(
      "n2",
      beside(
        "(SELECT (SELECT w AS m FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w) LIMIT 1)) s",
      ),
    ),
    reads(
      "n2u",
      beside(
        "(SELECT (SELECT w AS m FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w) UNION ALL SELECT NULL LIMIT 1)) s",
      ),
    ),
    reads(
      "n3",
      beside(
        "(WITH c AS (SELECT w AS m FROM clockgrove.world_memberships w WHERE clockgrove.membership_in_force(w) LIMIT 1) SELECT * FROM c) s",
      ),
    ),
    reads(
      "cy",
      beside(
        "(WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n FROM c) SEARCH DEPTH FIRST BY n SET m SELECT * FROM c) s",
      ),
    ),
    reads("n4", "SELECT ts_stat('SELECT 1') IS NOT NULL"),
    "CREATE FUNCTION clockgrove.count(x text) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;",
    reads("op", "SELECT 1 OPERATOR(public.=) 1"),
    reads("ur", "SELECT EXISTS (SELECT FROM public.secrets s)"),
    reads(
      "pv2",
      `DECLARE m clockgrove.worlds; BEGIN RETURN EXISTS (SELECT FROM ${WM} m WHERE ${R}(m)); END`,
      "plpgsql",
    ),
    "DO $$ BEGIN PERFORM 1 FROM clockgrove.world_memberships; END $$;",
    "CREATE TRIGGER retrieval_membership_invalidation AFTER INSERT ON clockgrove.world_memberships FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();",
    "CREATE TRIGGER cp AFTER INSERT ON clockgrove.world_memberships FOR EACH ROW EXECUTE FUNCTION clockgrove.cp();",
    "ALTER TABLE clockgrove.world_memberships DISABLE TRIGGER retrieval_membership_invalidation;",
    "ALTER TABLE clockgrove.world_memberships OWNER TO someone;",
    "SET search_path = public, pg_catalog;",
    "CREATE FUNCTION clockgrove.sp() RETURNS boolean LANGUAGE sql SET search_path TO public, pg_catalog AS $$ SELECT true $$;",
    reads("sc2", "SELECT set_config('search_path', 'public', true) IS NOT NULL"),
    "DROP FUNCTION clockgrove.helper(text);",
    "CREATE AGGREGATE clockgrove.agg(text) (SFUNC = textcat, STYPE = text);",
    reads("tc", beside("(SELECT x.m::text FROM (SELECT 1 AS m) x) s")),
    reads("ce", beside("(SELECT CASE WHEN true THEN 1 ELSE x.m END FROM (SELECT 1 AS m) x) s")),
    reads("cd", beside("generate_series(1, 2) AS g(n int)")),
    "SET role = someone;",
    "CREATE POLICY nu ON clockgrove.world_memberships FOR ALL WITH CHECK (clockgrove.membership_in_force(world_memberships));",
    // PR 1269's third review. The table's definition is pinned, and its row security is on.
    `ALTER TABLE ${WM} ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ONLY ${WM} FORCE ROW LEVEL SECURITY;`,
    "CREATE FUNCTION clockgrove.invalidate_retrieval_cache() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;",
    // A scalar subquery over `*` takes its source's column names, which an alias list renames.
    reads("h1a", beside(`(SELECT (SELECT * FROM (${row("z")}) AS q(m))) s`)),
    reads("h1b", beside(`(SELECT (SELECT q.* FROM (${row("z")}) AS q(m))) s`)),
    reads("h1c", beside(`(SELECT (WITH c(m) AS (${row("z")}) SELECT * FROM c)) s`)),
    reads("h1d", beside(`(SELECT (WITH c AS (${row("z")}) SELECT * FROM c AS q(m))) s`)),
    reads("h1e", beside(`(SELECT (SELECT * FROM (VALUES ((${row("z")}))) AS v(m))) s`)),
    reads(
      "h1f",
      beside(
        `(SELECT (WITH c(m) AS (${row("z")}) SELECT * FROM c UNION ALL SELECT NULL LIMIT 1)) s`,
      ),
    ),
    `CREATE POLICY h1p ON clockgrove.worlds USING (${beside(`(SELECT (SELECT * FROM (${row("z")}) AS q(m))) s`).slice(7)});`,
    `CREATE FUNCTION clockgrove.h1s() RETURNS boolean LANGUAGE sql BEGIN ATOMIC ${beside(`(SELECT (SELECT * FROM (${row("z")}) AS q(m))) s`)}; END;`,
    // A non-recursive WITH sees only earlier siblings, and an inner name hides an outer one.
    reads(
      "h2a",
      `WITH c AS (${row("m")}) SELECT EXISTS (WITH a AS (SELECT * FROM c), c AS (SELECT 1 AS x) SELECT FROM a, ${read()})`,
    ),
    reads(
      "h2b",
      `WITH c AS (${row("m")}) SELECT EXISTS (WITH c AS (SELECT 1 AS x FROM c, ${read()}) SELECT FROM c)`,
    ),
    reads(
      "h2c",
      `WITH c AS (${row("m")}) SELECT EXISTS (SELECT FROM (WITH c AS (SELECT 1 AS x) SELECT * FROM c) s, ${read()})`,
    ),
    reads(
      "h2d",
      `SELECT EXISTS (WITH a AS (SELECT * FROM b), b AS (SELECT 1 AS x) SELECT FROM a, ${read()})`,
    ),
    // The table's definition, its triggers and their functions are the pinned ones.
    `ALTER TABLE ${WM} ADD CONSTRAINT leak CHECK (clockgrove.k());`,
    `CREATE INDEX leak ON ${WM} (clockgrove.k());`,
    `CREATE TRIGGER retrieval_membership_invalidation BEFORE INSERT OR UPDATE ON ${WM} FOR EACH ROW EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();`,
    `CREATE TRIGGER st AFTER UPDATE ON ${WM} FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.invalidate_retrieval_cache();`,
    `ALTER TABLE clockgrove.worlds ADD COLUMN n bigint DEFAULT (SELECT count(*) FROM ${WM});`,
    `ALTER TABLE ${WM} ENABLE ROW LEVEL SECURITY;`,
    // A statement writes only db/schema's relations.
    reads(
      "l1a",
      "UPDATE pg_catalog.pg_class SET relrowsecurity = false WHERE relname = 'x' RETURNING true",
    ),
    reads("l1b", "INSERT INTO public.anything (x) VALUES ('1') RETURNING true"),
    "CREATE TABLE clockgrove.pg_class (relname text);",
    reads("l1c", "UPDATE pg_class SET relname = '' RETURNING true"),
    // Only the rule and the BESIDE functions run in a read's own WHERE, ON or policy expression.
    reads(
      "l2a",
      `SELECT count(*) > 0 FROM ${WM} m WHERE pg_catalog.set_config('app.journal_command', m.principal_id, false) IS NOT NULL AND ${R}(m)`,
    ),
    reads(
      "l2b",
      `SELECT EXISTS (SELECT FROM clockgrove.worlds w JOIN ${WM} m ON ${R}(m) AND clockgrove.k() WHERE EXISTS (SELECT FROM clockgrove.worlds x WHERE clockgrove.q()))`,
    ),
    `CREATE POLICY l2p ON ${WM} FOR SELECT USING (clockgrove.k() AND ${R}(world_memberships));`,
    reads(
      "l2c",
      `SELECT EXISTS (SELECT FROM ${WM} m WHERE ${R}(m) AND m.principal_id = current_setting('app.principal_id', true))`,
    ),
    // A search_path of names only, and a function name of two parts at most.
    "SET search_path = 1;",
    reads("n3p", "SELECT pg_catalog.count.x(1) > 0"),
    // One line per rule the third review reverted without failing this control: output names,
    // alias lists, `*` that fails closed, and the rest.
    reads(
      "ok2",
      beside(
        "(SELECT max(1), coalesce(1, 2), greatest(1, 2), ROW(1), CASE WHEN true THEN 1 END, (ARRAY[1])[1]) s",
      ),
    ),
    reads("rf", beside(`(SELECT max(1)) s`, "max")),
    reads("rc", beside(`(SELECT coalesce(1, 2)) s`, "coalesce")),
    reads("rg", beside(`(SELECT greatest(1, 2)) s`, "greatest")),
    reads("rw", beside(`(SELECT ROW(1)) s`, '"row"')),
    reads("rk", beside(`(SELECT CASE WHEN true THEN 1 END) s`, '"case"')),
    reads("rs", beside(`(SELECT (array_agg(1))[1]) s`, "array_agg")),
    reads("rv", beside(`(VALUES (1)) v`, "column1")),
    reads("ra", beside(`(SELECT 1 AS z) AS q(m)`)),
    reads("rt", `WITH c(m) AS (SELECT 1) SELECT EXISTS (SELECT FROM c, ${read()})`),
    reads("ro", beside(`(SELECT 1 AS z) o, LATERAL (SELECT o.*) s`)),
    reads("rx", beside(`(SELECT (x.r).* FROM (SELECT ROW(1) AS r) x) s`)),
    reads("ru", beside(`(SELECT * FROM unnest(ARRAY['a']) u) s`)),
    reads("rp", beside(`pg_catalog.pg_class c`)),
    reads("rd", `SELECT EXISTS (SELECT FROM clockgrove.worlds m, ${WM} m WHERE ${R}(m))`),
    `CREATE POLICY pw ON ${WM} FOR ALL USING (${R}(world_memberships)) WITH CHECK (true);`,
    "CREATE FUNCTION clockgrove.lc() RETURNS boolean LANGUAGE c AS 'x', 'y';",
    reads("sc3", "SELECT set_config('row_security', 'off', false) IS NOT NULL"),
    reads("lk", `BEGIN LOCK TABLE ${WM}; RETURN true; END`, "plpgsql"),
    reads("ag", `SELECT EXISTS (SELECT FROM ${WM} m WHERE ${R}(m) FILTER (WHERE true))`),
    reads("it", `INSERT INTO ${WM} (tenant_id) VALUES ('x') RETURNING true`),
    reads("dp", "BEGIN DISCARD PLANS; RETURN true; END", "plpgsql"),
    reads("da", "BEGIN DISCARD ALL; RETURN true; END", "plpgsql"),
    // A file inserts constants in a table of event types, and nothing else anywhere.
    "INSERT INTO clockgrove.event_type_uses (event_type) VALUES ('ok'), ('ok2');",
    `INSERT INTO ${WM} (tenant_id) VALUES ('x');`,
    `INSERT INTO clockgrove.event_type_uses (event_type) SELECT tenant_id FROM ${WM};`,
    `INSERT INTO clockgrove.event_type_uses (event_type) VALUES ((SELECT tenant_id FROM ${WM}));`,
    "INSERT INTO clockgrove.event_type_uses (event_type) VALUES ('x') RETURNING event_type;",
  ];
  const fixture = lines.join("\n");
  const at = (line, text = fixture) => text.split("\n")[line - 1];
  const unpinned = (line, text = fixture, file = "a.sql") =>
    `${file}:${line}: a statement that defines world_memberships, its trigger or its trigger's function is not the reviewed one; review it and list its digest ${pinOf(at(line, text))} in PINNED (scripts/check-membership-in-force.mjs): ${at(line, text).replace(/;$/u, "").slice(0, 60)}…`;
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
      new Map([2, 94, 108, 109, 110].map((line) => [pinOf(at(line)), `fixture line ${line}`])),
      new Set(["current_setting", "left", "clockgrove.f"]),
      new Map(),
    ),
    [
      "a.sql:4: clockgrove.f() is a BESIDE function, so it must be STABLE or IMMUTABLE",
      "a.sql:4: clockgrove.f() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:5: clockgrove.g() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:6: p ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:7: clockgrove.h() reads world_memberships as x 2 time(s), but clockgrove.membership_in_force(x) filters 1: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:10: clockgrove.b() calls clockgrove.membership_in_force(b, …), which can admit bans, outside the sites listed for it",
      "a.sql:10: clockgrove.b() reads world_memberships as b 1 time(s), but clockgrove.membership_in_force(b) filters 0: its call can admit bans outside the sites listed for it",
      "a.sql:12: clockgrove.pr(): the check does not accept the field CreateFunctionStmt.is_procedure",
      "a.sql:12: clockgrove.pr() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:13: clockgrove.q() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:14: u ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:15: the check does not accept a AlterPolicyStmt: ALTER POLICY r ON clockgrove.world_memberships USING (true)…",
      "a.sql:16: the check cannot read this ViewStmt; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: CREATE VIEW clockgrove.v AS SELECT * FROM clockgrove.world_m…",
      "a.sql:17: clockgrove.a() reads world_memberships as z 1 time(s), but clockgrove.membership_in_force(z) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:19: clockgrove.s() reads world_memberships as s 1 time(s), but clockgrove.membership_in_force(s) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:20: clockgrove.t() reads world_memberships as t 1 time(s), but clockgrove.membership_in_force(t) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:21: clockgrove.n() reads world_memberships as n 1 time(s), but clockgrove.membership_in_force(n) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:22: clockgrove.c(): the check does not accept the table's row type at body.SelectStmt.fromClause.RangeFunction.functions.List.items.FuncCall.args.TypeCast.typeName",
      "a.sql:22: clockgrove.c() calls clockgrove.membership_in_force(r, …), which can admit bans, outside the sites listed for it",
      "a.sql:23: the check does not accept a CreateTableAsStmt: CREATE TABLE clockgrove.copy AS SELECT * FROM clockgrove.wor…",
      "a.sql:24: clockgrove.d(): the check does not accept the node plpgsql.PLpgSQL_function.action.PLpgSQL_stmt_block.body.PLpgSQL_stmt_dynexecute",
      "a.sql:24: clockgrove.d(): the check cannot read a string naming the table: DELETE FROM clockgrove.world_memberships",
      'a.sql:25: clockgrove.e(): the check cannot parse its body: syntax error at or near ")"',
      "a.sql:26: clockgrove.sx(): the check does not accept the function schema_to_xml at body.SelectStmt.targetList.ResTarget.val.BoolExpr.args.NullTest.arg.FuncCall",
      "a.sql:27: clockgrove.bs(text) calls an unqualified or other membership_in_force(m, …), which can admit bans, outside the sites listed for it",
      "a.sql:27: clockgrove.bs(text) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:28: clockgrove.bs(int4) calls clockgrove.membership_in_force(m, …), which can admit bans, outside the sites listed for it",
      "a.sql:28: clockgrove.bs(int4) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: its call can admit bans outside the sites listed for it",
      "a.sql:29: pa ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:30: po ON clockgrove.worlds (USING) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:31: the check does not accept a AlterPolicyStmt: ALTER POLICY q ON clockgrove.worlds USING (true)…",
      "a.sql:32: pol ON clockgrove.world_memberships (USING) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:33: a grant on a table to PUBLIC gives every role its rows the policies admit; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: GRANT SELECT ON clockgrove.world_memberships TO PUBLIC…",
      "a.sql:34: AlterTableStmt: the check does not accept AlterTableStmt.cmds.AlterTableCmd.subtype AT_AddInherit",
      unpinned(34),
      "a.sql:35: AlterTableStmt: the check does not accept AlterTableStmt.cmds.AlterTableCmd.subtype AT_AttachPartition",
      "a.sql:35: AlterTableStmt: the check does not accept the node AlterTableStmt.cmds.AlterTableCmd.def.PartitionCmd",
      "a.sql:35: ALTER TABLE AT_AttachPartition can expose its rows; it mentions world_memberships, and reads belong in CREATE FUNCTION, CREATE PROCEDURE or CREATE POLICY: ALTER TABLE clockgrove.mp ATTACH PARTITION clockgrove.world_…",
      "a.sql:36: AlterTableStmt: the check does not accept AlterTableStmt.cmds.AlterTableCmd.subtype AT_DisableRowSecurity",
      unpinned(36),
      "a.sql:37: AlterTableStmt: the check does not accept AlterTableStmt.cmds.AlterTableCmd.subtype AT_NoForceRowSecurity",
      unpinned(37),
      "a.sql:38: CreateStmt: the check does not accept the field CreateStmt.inhRelations",
      unpinned(39),
      "a.sql:39: a trigger on world_memberships executes clockgrove.tf, which db/schema does not define",
      "a.sql:40: allowlist entry clockgrove.al(text):m must match exactly one read; clockgrove.al(text) has 2",
      "a.sql:40: clockgrove.al(text) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:41: clockgrove.al(int4) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:42: clockgrove.uni() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:43: clockgrove.unp() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:44: clockgrove.lu(): the check cannot parse its body: PostgreSQL's PL/pgSQL parser returned no function body",
      "a.sql:45: clockgrove.ex(): the check does not accept the node plpgsql.PLpgSQL_function.action.PLpgSQL_stmt_block.body.PLpgSQL_stmt_dynexecute",
      "a.sql:46: clockgrove.ef(): the check does not accept the node plpgsql.PLpgSQL_function.action.PLpgSQL_stmt_block.body.PLpgSQL_stmt_dynexecute",
      "a.sql:46: clockgrove.ef(): the check cannot read a string naming the table: world_memberships",
      "a.sql:47: clockgrove.ee(): the check does not accept the node plpgsql.PLpgSQL_function.action.PLpgSQL_stmt_block.body.PLpgSQL_stmt_dynexecute",
      "a.sql:47: clockgrove.ee(): the check cannot read a string naming the table: SELECT 1 FROM clockgrove.world_memberships",
      "a.sql:48: clockgrove.qx(): the check does not accept the function query_to_xml at body.SelectStmt.targetList.ResTarget.val.NullTest.arg.FuncCall",
      'a.sql:49: clockgrove.up(): the check cannot parse its body: "e.x" is not a known variable',
      "a.sql:50: clockgrove.as() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:52: clockgrove.sel() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:53: clockgrove.orr() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:54: clockgrove.nt() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:55: clockgrove.cs() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:56: clockgrove.nn() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:57: clockgrove.co() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:58: clockgrove.tw() reads world_memberships as m 2 time(s), but clockgrove.membership_in_force(m) filters 1: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:59: clockgrove.un(): the check does not accept the table's row type at body.SelectStmt.targetList.ResTarget.val.BoolExpr.args.SubLink.subselect.SelectStmt.fromClause.RangeFunction.functions.List.items.FuncCall.args.TypeCast.typeName",
      "a.sql:59: clockgrove.un() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:60: clockgrove.pm(clockgrove.world_memberships): the check does not accept the table's row type at CreateFunctionStmt.parameters.FunctionParameter.argType",
      "a.sql:60: clockgrove.pm(clockgrove.world_memberships) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:61: clockgrove.lp() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:62: clockgrove.sc() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:63: clockgrove.pv() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: a PL/pgSQL variable is also named m",
      "a.sql:64: CreateStmt: the check does not accept the table's row type at CreateStmt.tableElts.ColumnDef.typeName",
      "a.sql:65: clockgrove.rr(): the check does not accept the table's row type at CreateFunctionStmt.returnType",
      "a.sql:66: clockgrove.dm(): the check does not accept the field body.SelectStmt.withClause.ctes.CommonTableExpr.ctequery.DeleteStmt.returningClause",
      "a.sql:66: clockgrove.dm() reads world_memberships as w 2 time(s), but clockgrove.membership_in_force(w) filters 1: w also names a column of another FROM item in scope",
      "a.sql:67: clockgrove.du() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:68: clockgrove.ni() reads world_memberships as nullif 1 time(s), but clockgrove.membership_in_force(nullif) filters 0: nullif also names a column of another FROM item in scope",
      "a.sql:69: clockgrove.jr(): the check does not accept the field body.SelectStmt.targetList.ResTarget.val.SubLink.subselect.SelectStmt.fromClause.RangeSubselect.subquery.SelectStmt.fromClause.JoinExpr.alias",
      "a.sql:69: clockgrove.jr() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:70: clockgrove.af(clockgrove.world_memberships): the check does not accept the table's row type at CreateFunctionStmt.parameters.FunctionParameter.argType",
      "a.sql:70: clockgrove.af(clockgrove.world_memberships): the check does not accept the field plpgsql.PLpgSQL_function.aliases",
      "a.sql:72: clockgrove.dup(text) is defined again (first at a.sql:71); define it once",
      "a.sql:73: the check does not accept a RenameStmt: ALTER FUNCTION clockgrove.perm(text) RENAME TO membership_in…",
      "a.sql:74: the check does not accept a DropStmt: DROP FUNCTION clockgrove.membership_in_force…",
      "a.sql:75: the check does not accept a AlterObjectSchemaStmt: ALTER FUNCTION clockgrove.membership_in_force SET SCHEMA pub…",
      "a.sql:76: only clockgrove.membership_in_force may be named membership_in_force; another could stand in for it through search_path",
      "a.sql:77: the check does not accept a RenameStmt: ALTER SCHEMA clockgrove RENAME TO old…",
      "a.sql:78: clockgrove.dr(): the check does not accept a DropStmt in a body",
      "a.sql:78: clockgrove.dr(): the check does not accept the node body.DropStmt",
      "a.sql:80: clockgrove.poly(anyelement): the check does not accept the type anyelement at CreateFunctionStmt.parameters.FunctionParameter.argType",
      "a.sql:81: clockgrove.n1() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:82: clockgrove.fb(): the check does not accept the FROM function jsonb_populate_record",
      "a.sql:82: clockgrove.fb() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:83: clockgrove.u2() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:84: clockgrove.n2() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:85: clockgrove.n2u() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:86: clockgrove.n3() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:87: clockgrove.cy(): the check does not accept the field body.SelectStmt.targetList.ResTarget.val.SubLink.subselect.SelectStmt.fromClause.RangeSubselect.subquery.SelectStmt.withClause.ctes.CommonTableExpr.search_clause",
      "a.sql:88: clockgrove.n4(): the check does not accept the function ts_stat at body.SelectStmt.targetList.ResTarget.val.NullTest.arg.FuncCall",
      "a.sql:89: clockgrove.count(text) takes the name of a built-in function the schema calls unqualified",
      "a.sql:90: clockgrove.op(): the check does not accept the operator public.= at body.SelectStmt.targetList.ResTarget.val.A_Expr",
      "a.sql:91: clockgrove.ur(): the check cannot read the relation public.secrets, which db/schema does not define",
      "a.sql:92: clockgrove.pv2() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: a PL/pgSQL variable is also named m",
      "a.sql:93: DO block reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      unpinned(95),
      "a.sql:95: a trigger on world_memberships executes clockgrove.cp, which db/schema does not define",
      unpinned(96),
      "a.sql:97: AlterTableStmt: the check does not accept AlterTableStmt.cmds.AlterTableCmd.subtype AT_ChangeOwner",
      "a.sql:97: AlterTableStmt: the check does not accept the field AlterTableStmt.cmds.AlterTableCmd.newowner",
      unpinned(97),
      "a.sql:98: VariableSetStmt: the check does not accept search_path public, pg_catalog at VariableSetStmt",
      "a.sql:99: clockgrove.sp(): the check does not accept search_path public, pg_catalog at CreateFunctionStmt.options.DefElem.arg.VariableSetStmt",
      "a.sql:100: clockgrove.sc2(): the check does not accept set_config of search_path at body.SelectStmt.targetList.ResTarget.val.NullTest.arg.FuncCall",
      "a.sql:101: the check does not accept a DropStmt: DROP FUNCTION clockgrove.helper(text)…",
      "a.sql:102: the check does not accept a DefineStmt: CREATE AGGREGATE clockgrove.agg(text) (SFUNC = textcat, STYP…",
      "a.sql:103: clockgrove.tc() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:104: clockgrove.ce() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:105: clockgrove.cd(): the check does not accept a column definition list at body.SelectStmt.targetList.ResTarget.val.SubLink.subselect.SelectStmt.fromClause.RangeFunction",
      "a.sql:106: VariableSetStmt: the check does not accept the setting role at VariableSetStmt",
      "a.sql:107: nu ON clockgrove.world_memberships admits reads of world_memberships without a USING expression",
      "a.sql:111: clockgrove.h1a(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:111: clockgrove.h1a() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: a FROM item in scope of w has an alias column list",
      "a.sql:111: clockgrove.h1a() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:112: clockgrove.h1b(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:112: clockgrove.h1b() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: a FROM item in scope of w has an alias column list",
      "a.sql:112: clockgrove.h1b() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:113: clockgrove.h1c(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:113: clockgrove.h1c() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: the check cannot list the columns of a FROM item in scope of w",
      "a.sql:113: clockgrove.h1c() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:114: clockgrove.h1d(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:114: clockgrove.h1d() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: a FROM item in scope of w has an alias column list",
      "a.sql:114: clockgrove.h1d() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:115: clockgrove.h1e(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:115: clockgrove.h1e() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: a FROM item in scope of w has an alias column list",
      "a.sql:115: clockgrove.h1e() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:116: clockgrove.h1f(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:116: clockgrove.h1f() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: the check cannot list the columns of a FROM item in scope of w",
      "a.sql:116: clockgrove.h1f() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:117: h1p ON clockgrove.worlds (USING): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:117: h1p ON clockgrove.worlds (USING) reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: a FROM item in scope of w has an alias column list",
      "a.sql:117: h1p ON clockgrove.worlds (USING) reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:118: clockgrove.h1s(): the check does not accept a scalar subquery whose first output is a `*`, in a statement that reads the table",
      "a.sql:118: clockgrove.h1s() reads world_memberships as w 1 time(s), but clockgrove.membership_in_force(w) filters 0: a FROM item in scope of w has an alias column list",
      "a.sql:118: clockgrove.h1s() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:119: clockgrove.h2a(): the check does not accept the non-recursive common table expression a naming itself or a later sibling, in a statement that reads the table",
      "a.sql:119: clockgrove.h2a(): the check does not accept the common table expression name c used twice, in a statement that reads the table",
      "a.sql:120: clockgrove.h2b(): the check does not accept the common table expression name c used twice, in a statement that reads the table",
      "a.sql:120: clockgrove.h2b(): the check does not accept the non-recursive common table expression c naming itself or a later sibling, in a statement that reads the table",
      "a.sql:121: clockgrove.h2c(): the check does not accept the common table expression name c used twice, in a statement that reads the table",
      "a.sql:122: clockgrove.h2d(): the check does not accept the non-recursive common table expression a naming itself or a later sibling, in a statement that reads the table",
      unpinned(123),
      unpinned(124),
      unpinned(125),
      unpinned(126),
      "a.sql:127: AlterTableStmt: the check does not accept a subquery in a table, index or trigger definition",
      "a.sql:128: PINNED statement d6e52d9b6e756405a6c6d8486b0fff08 appears again: ALTER TABLE clockgrove.world_memberships ENABLE ROW LEVEL SE…",
      "a.sql:129: clockgrove.l1a(): the check cannot read the UpdateStmt target pg_catalog.pg_class, which db/schema does not define",
      "a.sql:130: clockgrove.l1b(): the check cannot read the InsertStmt target public.anything, which db/schema does not define",
      "a.sql:132: clockgrove.l1c(): the check cannot read the UpdateStmt target .pg_class, which db/schema does not define",
      "a.sql:133: clockgrove.l2a(): the check does not accept a call of set_config in the WHERE, ON or policy expression of a read of the table: only the rule and the BESIDE functions may run there",
      "a.sql:134: clockgrove.l2b(): the check does not accept a call of clockgrove.q in the WHERE, ON or policy expression of a read of the table: only the rule and the BESIDE functions may run there",
      "a.sql:134: clockgrove.l2b(): the check does not accept a call of clockgrove.k in the WHERE, ON or policy expression of a read of the table: only the rule and the BESIDE functions may run there",
      "a.sql:135: l2p ON clockgrove.world_memberships (USING): the check does not accept a call of clockgrove.k in the WHERE, ON or policy expression of a read of the table: only the rule and the BESIDE functions may run there",
      "a.sql:137: VariableSetStmt: the check does not accept a search_path that is not a list of names at VariableSetStmt",
      "a.sql:138: clockgrove.n3p(): the check does not accept the function pg_catalog.count.x at body.SelectStmt.targetList.ResTarget.val.A_Expr.lexpr.FuncCall",
      "a.sql:140: clockgrove.rf() reads world_memberships as max 1 time(s), but clockgrove.membership_in_force(max) filters 0: max also names a column of another FROM item in scope",
      "a.sql:141: clockgrove.rc() reads world_memberships as coalesce 1 time(s), but clockgrove.membership_in_force(coalesce) filters 0: coalesce also names a column of another FROM item in scope",
      "a.sql:142: clockgrove.rg() reads world_memberships as greatest 1 time(s), but clockgrove.membership_in_force(greatest) filters 0: greatest also names a column of another FROM item in scope",
      "a.sql:143: clockgrove.rw() reads world_memberships as row 1 time(s), but clockgrove.membership_in_force(row) filters 0: row also names a column of another FROM item in scope",
      "a.sql:144: clockgrove.rk() reads world_memberships as case 1 time(s), but clockgrove.membership_in_force(case) filters 0: case also names a column of another FROM item in scope",
      "a.sql:145: clockgrove.rs() reads world_memberships as array_agg 1 time(s), but clockgrove.membership_in_force(array_agg) filters 0: array_agg also names a column of another FROM item in scope",
      "a.sql:146: clockgrove.rv() reads world_memberships as column1 1 time(s), but clockgrove.membership_in_force(column1) filters 0: column1 also names a column of another FROM item in scope",
      "a.sql:147: clockgrove.ra() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: a FROM item in scope of m has an alias column list",
      "a.sql:148: clockgrove.rt() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: m also names a column of another FROM item in scope",
      "a.sql:149: clockgrove.ro() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:150: clockgrove.rx() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:151: clockgrove.ru() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:152: clockgrove.rp() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: the check cannot list the columns of a FROM item in scope of m",
      "a.sql:153: clockgrove.rd() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: another FROM item of its query is also named m",
      "a.sql:154: pw ON clockgrove.world_memberships (WITH CHECK) reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:155: clockgrove.lc(): the check cannot read a body in c",
      "a.sql:156: clockgrove.sc3(): the check does not accept set_config of row_security at body.SelectStmt.targetList.ResTarget.val.NullTest.arg.FuncCall",
      "a.sql:157: clockgrove.lk() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: it is not read through a query's FROM, UPDATE or DELETE",
      "a.sql:158: clockgrove.ag() reads world_memberships as m 1 time(s), but clockgrove.membership_in_force(m) filters 0: no call is a top-level AND conjunct of the read's own WHERE, JOIN … ON or policy expression",
      "a.sql:159: clockgrove.it() reads world_memberships as world_memberships 1 time(s), but clockgrove.membership_in_force(world_memberships) filters 0: it is an INSERT or MERGE target, which no WHERE filters",
      "a.sql:161: clockgrove.da(): the check does not accept body.DiscardStmt.target DISCARD_ALL",
      ...[163, 164, 165, 166].map(
        (line) =>
          `a.sql:${line}: the check does not accept a InsertStmt: ${at(line).replace(/;$/u, "").slice(0, 60)}…`,
      ),
      "db/schema must ENABLE and FORCE ROW LEVEL SECURITY on world_memberships once each; it enables it 2 time(s) and forces it 1",
      "stale membership allowlist entry (matches no read): clockgrove.f",
      "stale membership allowlist entry (matches no read): pol ON clockgrove.world_memberships:world_memberships",
      "stale membership allowlist entry (matches no read): clockgrove.bs(text):m",
      "stale BESIDE entry (no read's WHERE, ON or policy calls it): left",
      "stale BESIDE entry (no read's WHERE, ON or policy calls it): clockgrove.f",
    ],
    "membership in-force negative control",
  );
  // The rule must be the reviewed one: its signature, its default and its body, `OR true` included.
  const rule = (body) => RULE_SQL.replace(/RETURN .*;$/u, `RETURN ${body};`);
  assert.deepEqual(
    membershipProblems(
      [
        [
          "r.sql",
          `CREATE FUNCTION ${RULE}(m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$ SELECT m.revoked_at IS NULL $$;`,
        ],
        ["s.sql", RULE_SQL.replace("DEFAULT false", "DEFAULT true")],
        ["t.sql", rule("m.committed_at <= pg_catalog.statement_timestamp() OR true")],
        ["x.sql", "CREATE FUNCTION clockgrove.x( SELECT FROM clockgrove.world_memberships;"],
      ],
      new Map(),
      new Map(),
      new Map(),
      new Set(),
      new Map(),
    ),
    [
      'x.sql: PostgreSQL\'s parser refuses the file: syntax error at or near "SELECT"',
      "r.sql:1: clockgrove.membership_in_force differs from RULE_SQL in scripts/check-membership-in-force.mjs; change both, under review",
      "s.sql:1: clockgrove.membership_in_force(clockgrove.world_memberships,bool) is defined again (first at r.sql:1); define it once",
      "s.sql:1: clockgrove.membership_in_force differs from RULE_SQL in scripts/check-membership-in-force.mjs; change both, under review",
      "t.sql:1: clockgrove.membership_in_force(clockgrove.world_memberships,bool) is defined again (first at r.sql:1); define it once",
      "t.sql:1: clockgrove.membership_in_force differs from RULE_SQL in scripts/check-membership-in-force.mjs; change both, under review",
      "clockgrove.membership_in_force is defined 3 times in db/schema; expected once",
      "db/schema must ENABLE and FORCE ROW LEVEL SECURITY on world_memberships once each; it enables it 0 time(s) and forces it 0",
    ],
    "membership in-force rule control",
  );
  // The table is the reviewed one: its columns, its row security, its trigger's timing and its
  // trigger function's body. Each differs here from what `reviewed` pins, and FORCE is missing.
  const reviewed = [
    `CREATE TABLE ${WM} (committed_at timestamptz);`,
    `ALTER TABLE ${WM} ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${WM} FORCE ROW LEVEL SECURITY;`,
    `CREATE TRIGGER t AFTER UPDATE ON ${WM} FOR EACH ROW EXECUTE FUNCTION clockgrove.tf();`,
    "CREATE FUNCTION clockgrove.tf() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;",
  ];
  const changed = [
    RULE_SQL,
    `CREATE TABLE ${WM} (committed_at date);`,
    reviewed[1],
    `CREATE TRIGGER t BEFORE UPDATE ON ${WM} FOR EACH ROW EXECUTE FUNCTION clockgrove.tf();`,
    "CREATE FUNCTION clockgrove.tf() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.revoked_at := NULL; RETURN NEW; END $$;",
  ].join("\n");
  assert.deepEqual(
    membershipProblems(
      [["d.sql", changed]],
      new Map(),
      new Map(),
      new Map(reviewed.map((sql, index) => [pinOf(sql), `reviewed ${index}`])),
      new Set(),
      new Map(),
    ),
    [
      unpinned(2, changed, "d.sql"),
      unpinned(4, changed, "d.sql"),
      unpinned(5, changed, "d.sql"),
      "db/schema must ENABLE and FORCE ROW LEVEL SECURITY on world_memberships once each; it enables it 1 time(s) and forces it 0",
      `PINNED statement ${pinOf(reviewed[0])} is not in db/schema: reviewed 0`,
      `PINNED statement ${pinOf(reviewed[2])} is not in db/schema: reviewed 2`,
      `PINNED statement ${pinOf(reviewed[3])} is not in db/schema: reviewed 3`,
      `PINNED statement ${pinOf(reviewed[4])} is not in db/schema: reviewed 4`,
    ],
    "membership in-force definition control",
  );
  // The grammar fails closed: a field the check does not know, here added to the rule's call and to
  // its argument, fails where the same read passes without it.
  const guarded = [
    [
      "g.sql",
      [
        RULE_SQL,
        reviewed[0],
        reads("gd", `SELECT EXISTS (SELECT FROM ${WM} gd WHERE ${R}(gd))`),
        reviewed[1],
        reviewed[2],
      ].join("\n"),
    ],
  ];
  const tabled = new Map(reviewed.slice(0, 3).map((sql) => [pinOf(sql), "guarded"]));
  // A function that puts SQL together is the reviewed one, and never names the table.
  const dynamic = (stores) =>
    `CREATE FUNCTION clockgrove.dy() RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'DELETE FROM ${stores}'; END $$;`;
  const named = "clockgrove.dy()";
  const refusals = (sql, digest) =>
    membershipProblems(
      [...guarded, ["y.sql", sql]],
      new Map(),
      new Map(),
      tabled,
      new Set(),
      new Map([[named, digest]]),
    ).map((problem) => problem.slice(0, 70));
  assert.deepEqual(refusals(dynamic("clockgrove.a"), pinOf(dynamic("clockgrove.a"))), []);
  assert.deepEqual(refusals(dynamic("clockgrove.b"), pinOf(dynamic("clockgrove.a"))), [
    "y.sql:1: clockgrove.dy() puts SQL together and is not the reviewed one; review it".slice(
      0,
      70,
    ),
  ]);
  assert.deepEqual(refusals(dynamic(WM), pinOf(dynamic(WM))), [
    "y.sql:1: clockgrove.dy() puts SQL together, so it may not name world_memberships".slice(0, 70),
  ]);
  assert.deepEqual(
    membershipProblems(guarded, new Map(), new Map(), tabled, new Set(), new Map()),
    [],
  );
  inject = (tree) =>
    JSON.stringify(tree, (_, node) => {
      if (
        names(node?.FuncCall?.funcname).join(".") === RULE &&
        single(node.FuncCall.args?.[0]) === "gd"
      )
        node.FuncCall.added = true;
      if (single(node) === "gd") node.ColumnRef.added = true;
      return node;
    });
  try {
    assert.deepEqual(
      membershipProblems(guarded, new Map(), new Map(), tabled, new Set(), new Map()),
      [
        "g.sql:3: clockgrove.gd(): the check does not accept the field body.SelectStmt.targetList.ResTarget.val.SubLink.subselect.SelectStmt.whereClause.FuncCall.args.ColumnRef.added",
        "g.sql:3: clockgrove.gd(): the check does not accept the field body.SelectStmt.targetList.ResTarget.val.SubLink.subselect.SelectStmt.whereClause.FuncCall.added",
      ],
      "membership in-force grammar guard",
    );
  } finally {
    inject = undefined;
  }
  const directory = path.join(root, "db/schema");
  const files = [];
  for (const name of (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort())
    files.push([`db/schema/${name}`, await readFile(path.join(directory, name), "utf8")]);
  const problems = membershipProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(
    `membership in force: PostgreSQL's parser read all ${files.length} schema files in the check's grammar; every world_memberships read is filtered by ${RULE} or is one of ${ALLOWED.size} allowed, with bans at ${BANS.size} sites, beside ${BESIDE.size} functions, its definition pinned by ${PINNED.size} statements`,
  );
}
