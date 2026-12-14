# ADR: PostgreSQL's parser reads the schema for the membership check

**Status:** Accepted  
**Version:** 1.4  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Waves 0–9 (`scripts/check-membership-in-force.mjs`)  
**Scope:** Repository checks that read `db/schema/*.sql` (issues 1213, 1262; PR 1269 reviews)

---

## Decision

`scripts/check-membership-in-force.mjs` reads `db/schema` through `libpg-query` 18.3.0 (root dev dependency): PostgreSQL 18's own parser (libpg_query) compiled to WebAssembly. It uses `parseSync` for each file, every SQL function's body and each SQL text inside a PL/pgSQL body, `parsePlPgSQLSync` for every PL/pgSQL body, and `scanSync` to split a PL/pgSQL assignment. The check walks the parse trees rather than the text, so comments and string contents never count as code, and an escaped name counts as the name. Anything the parser refuses fails the check: a file, or any function body.

## Threat model

The check stops an honest author's statement that reads the table without the rule, and it fails closed on what it cannot read. A hostile author is stopped by review of `db/schema`, which is a protected review path.

## The check accepts only the SQL the schema uses

Two review rounds of PR 1269 each found new forms that a list of refused forms missed. So the check is an allowlist that fails closed by construction. Anything outside it fails with its node path, in a file, a function body, a policy or a DO block:

- **Node kinds and fields:** every parse-tree node kind the schema uses, with its fields as `@pgsql/types` 18.0.0 names them, and the enum values it uses. Another kind, field or value fails: MERGE, ALTER FUNCTION, DROP, RENAME, OWNER TO, CREATE RULE or AGGREGATE, OUT parameters, INTERSECT, a FULL JOIN, a CTE's SEARCH or CYCLE, or a field a new parser version adds. PL/pgSQL has its own list, without EXECUTE, OPEN, ALIAS FOR or `#variable_conflict`.
- **Statements:** a file may hold only the statement kinds the schema uses. A function body or DO block may hold only SELECT, INSERT, UPDATE, DELETE, LOCK and ALTER TABLE.
- **Functions:**
  - Built-ins are named, called unqualified or in `pg_catalog`.
  - No schema function may take a built-in's name, so an unqualified call always reaches `pg_catalog`.
  - Other calls must name a function db/schema defines, or pgvector's `public.vector_norm`.
  - Functions that run query text or read tables by name are never allowed: `query_to_xml`, `ts_stat`, `ts_rewrite`, `*_to_xml` and their kin.
- **FROM functions:** a FROM may call only listed built-ins with known output columns, or schema functions. A schema function's columns are its `RETURNS TABLE` names, one scalar column, or a schema table's columns.
- **Operators, types and settings:**
  - Operators are the ones the schema uses.
  - Types are the built-ins it uses, plus db/schema's own tables. The table's row type is allowed only in the rule and its GRANT and REVOKE, and polymorphic types are never allowed.
  - `search_path` is `''` in a file. A function's starts with `pg_catalog` and names only schemas db/schema creates.
  - `set_config` sets only listed settings.
- **Relations:** a FROM reads only db/schema's tables and views, a trigger's transition tables, a common table expression in scope, or five listed catalog relations.

## The check refuses what it would have to model

The third review of PR 1269 found two bypasses that were not gaps in the grammar: each was a form whose names or scope the check modelled differently from PostgreSQL. So where the check would have to reason about a form to stay sound, it refuses the form, with its line. The schema uses none of them where they are refused.

- **In a statement that reads the table:**
  - a scalar subquery whose first output is a `*` or `item.*`. It takes its name from its source's columns, which an alias column list renames;
  - a common table expression name used twice, where the inner one hides the outer;
  - a non-recursive common table expression that names itself or a later sibling. PostgreSQL resolves that name outside the WITH.
- **In scope of a read:** a FROM item with an alias column list (`AS q(m)`), on a subquery, a relation, a common table expression, VALUES or a function.
- **In a read's own WHERE, JOIN … ON or policy expression:** a call of any function but the rule and the `BESIDE` functions. PostgreSQL fixes no order between the conjuncts of a clause, so another call there could run on a row the rule goes on to refuse. A `BESIDE` function of db/schema must be STABLE or IMMUTABLE, and a stale entry fails.
- **Statements on the table:** every CREATE TABLE, ALTER TABLE, CREATE INDEX and CREATE TRIGGER on the table, and every function one of its triggers executes, must be in `PINNED`, by the digest of its parse tree. So none of these can change without `PINNED` changing under review: a column, a CHECK, a DEFAULT, an index expression, a trigger's timing or events, the trigger function's body. An entry no statement matches fails too.
- **Row security:** db/schema must ENABLE and FORCE ROW LEVEL SECURITY on the table, once each.
- **Writes:** an INSERT, UPDATE or DELETE target must be a relation db/schema defines, and none named `pg_…`.
- **Names:** a function name has at most a schema part, and a `search_path` is a list of names.
- **Table definitions:** no subquery in any table, index or trigger definition.

Two forms stay modelled, because statements that read the table use them:

- **A common table expression's column list** (`actor_memory_scope`, `consolidation_source_available`): its names count together with the query's own, a superset.
- **WITH RECURSIVE** (the same two functions): every sibling is in scope, as in PostgreSQL.

**Not proven: evaluation order across query levels.** PostgreSQL may merge a subquery into its parent. A call in another level's WHERE that takes a column of a read can then run before the rule. Review stops that, not the check.

## What the check proves of each read

A read is a range over `clockgrove.world_memberships` in a query's FROM, JOIN, UPDATE or DELETE, or a policy's own table (issue 1262). It passes only when `clockgrove.membership_in_force(<alias>)` filters that read:

- **Where the call stands.** The call is a top-level conjunct of one of these, each clause on its own:
  - the read's own WHERE;
  - a JOIN … ON that cannot null-extend the read;
  - the policy's USING or WITH CHECK.

  A top-level conjunct is reachable from the clause's root through AND only. So a call under OR, NOT, CASE, IS [NOT] NULL, COALESCE, a comparison, HAVING or the select list does not count.
- **What `<alias>` names.** `<alias>` must name that read where the call stands. PostgreSQL resolves a bare name as a column of any query level first, then as a range, innermost level first. So:
  - no other FROM item of that query has the name;
  - no FROM item in scope has an output column of that name: a table, view, subquery, common table expression or FROM function;
  - in PL/pgSQL, no variable or parameter has it.
- **How output columns are named.** The check names output columns as PostgreSQL's FigureColname does:
  - with its strengths, so a cast or CASE yields to a stronger name;
  - a scalar subquery takes its first column's name, through set operations, unless that column is a `*`;
  - a query's own WITH is in scope of its `*`;
  - a DML statement's columns are its RETURNING list.

  A form the check cannot name fails if a read's name is in its scope, such as `unnest`, whose columns depend on its argument's type.
- **The rule is the reviewed one.**
  - Its one CREATE must parse to the same tree as `RULE_SQL` in the check, locations aside. So its body, signature and default cannot change, `OR true` included.
  - Only that function bears the name.
  - Calls to it must be schema-qualified.
- **Triggers.** A row trigger on the table hands each written row to its function. The one trigger and its function are `PINNED`, so a transition table, another trigger, a BEFORE timing or a changed function body fails.
- **Each definition counts once.** Every function signature and policy is defined once, so an allowlist or BANS entry exempts one read however often its function is redefined.

A read the check cannot prove fails. An INSERT or MERGE target has no WHERE, so it always fails. An allowlist entry still exempts exactly one read of one signature. A call that can admit bans filters its read only at a listed BANS site.

## What we looked at

- **A hand-written lexer** (the first fix for issue 1213, and the splitter from #1211): it has to re-implement nested comments, escape strings, dollar quotes and quoted names, and it cannot tell a function body from any other string. Every gap it leaves is a way to hide a read from a security check.
- **`pgsql-ast-parser`** (a nearley grammar) and **`node-sql-parser`** (a PEG grammar): each re-implements PostgreSQL's syntax rather than using it. Wherever their grammar differs from the database's, a statement is either refused falsely or misread, and a misread can hide a read.
- **`libpg-query`:** PostgreSQL's parser itself, so it accepts exactly what the database accepts, PL/pgSQL included.

## The dependency

- **Package:** `libpg-query` 18.3.0. **Licence:** MIT. **Size:** 1.8 MB unpacked, of which 1.7 MB is `wasm/libpg-query.wasm`. **Dependency:** one, `@pgsql/types` 18.0.0 (MIT, 132 kB of type declarations).
- **No install script:** neither package declares `preinstall`, `install` or `postinstall`. The WebAssembly ships prebuilt, so nothing compiles or downloads at install, and no native binary is involved.
- It was already a root dev dependency, pinned exactly in `package.json` and `pnpm-lock.yaml`. Nothing has used it since PR #601 (issue 584) removed `scripts/database/contract-steps.mjs`.

## Consequences

The check depends on the parser's PostgreSQL major version matching the database's (18). Moving PostgreSQL to a new major version moves `libpg-query` to the same major in the same change. `parsePlPgSQLSync` resolves variable names as PostgreSQL's compiler does, without the catalog, so it cannot compile a body that assigns to a field of a `%ROWTYPE` variable. Such a body fails: declare the variable by its composite type name instead, which PostgreSQL treats the same way (`write_cognitive_embedding(jsonb)` does). The grammar lists only what the schema uses today, so a schema change that uses a new form, built-in, operator, type or FROM function fails until the check accepts it, in the same reviewed change. The same holds for a change to `world_memberships`, its trigger or the trigger's function (`PINNED`; the failure prints the new digest), and for a new function called in a read's WHERE (`BESIDE`). A digest is of the parser's tree, so a `libpg-query` upgrade may change every digest at once.
