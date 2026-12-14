# ADR: PostgreSQL's parser reads the schema for the membership check

**Status:** Accepted  
**Version:** 1.2  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Waves 0–9 (`scripts/check-membership-in-force.mjs`)  
**Scope:** Repository checks that read `db/schema/*.sql` (issues 1213, 1262; PR 1269 review)

---

## Decision

`scripts/check-membership-in-force.mjs` reads `db/schema` through `libpg-query` 18.3.0 (root dev dependency): PostgreSQL 18's own parser (libpg_query) compiled to WebAssembly. It uses `parseSync` for each file, every SQL function's body and each SQL text inside a PL/pgSQL body, `parsePlPgSQLSync` for every PL/pgSQL body, and `scanSync` to split a PL/pgSQL assignment. The check walks the parse trees rather than the text, so comments and string contents never count as code, and an escaped name counts as the name. Anything the parser refuses fails the check: a file, or any function body.

## What the check proves of each read

A read is a range over `clockgrove.world_memberships` in a query's FROM, JOIN, UPDATE or DELETE, or a policy's own table (issue 1262). It passes only when `clockgrove.membership_in_force(<alias>)` filters that read:

- The call is a top-level conjunct of the read's own WHERE, of a JOIN … ON that cannot null-extend the read, or of the policy's USING or WITH CHECK, each clause on its own. A top-level conjunct is reachable from the clause's root through AND only, so a call under OR, NOT, CASE, IS [NOT] NULL, COALESCE, a comparison, HAVING or the select list does not count.
- `<alias>` names that read where the call stands. PostgreSQL resolves a bare name as a column of any query level first, then as a range, innermost level first. So no other FROM item of that query has the name, and no subquery, common table expression or table function in scope has an output column of that name. In PL/pgSQL, no variable or parameter has it either, since `variable_conflict` can make a variable win.
- No table, view, function result, column definition list or `RETURNS TABLE` has the table's row type. Such a column could stand in for the read's name, so the check refuses each one. A table's own columns therefore never shadow the name.
- Output columns are named as PostgreSQL's FigureColname names them: a target's alias, a column's or function's name, `nullif`, `case`, `coalesce` and the like. A DML statement's columns are its RETURNING list, and `*` includes an aliased join's renamed columns. An expression the check cannot name fails.
- The rule is the real one. `clockgrove.membership_in_force(m clockgrove.world_memberships, with_bans boolean DEFAULT false) RETURNS boolean` is defined exactly once, and only that function bears the name. Calls must be schema-qualified. No other statement, in a file or in a body, may name it: no DROP, ALTER, RENAME, SET SCHEMA or rename to it. Nothing may rename or drop the `clockgrove` schema. GRANT and REVOKE are allowed.
- Every function signature and policy is defined once, so an allowlist or BANS entry exempts one read however often its function is redefined.
- The check knows the fields of each parse-tree node it relies on, as `@pgsql/types` 18.0.0 lists them. A field it does not know, such as one a new parser version adds or renames, fails closed.

A read the check cannot prove, such as one under a FROM item whose output columns it cannot list, fails. An INSERT or MERGE target has no WHERE and always fails. An allowlist entry still exempts exactly one read of one signature. A call that can admit bans filters its read only at a listed BANS site.

## What we looked at

- **A hand-written lexer** (the first fix for issue 1213, and the splitter from #1211): it has to re-implement nested comments, escape strings, dollar quotes and quoted names, and it cannot tell a function body from any other string. Every gap it leaves is a way to hide a read from a security check.
- **`pgsql-ast-parser`** (a nearley grammar) and **`node-sql-parser`** (a PEG grammar): each re-implements PostgreSQL's syntax rather than using it. Wherever their grammar differs from the database's, a statement is either refused falsely or misread, and a misread can hide a read.
- **`libpg-query`:** PostgreSQL's parser itself, so it accepts exactly what the database accepts, PL/pgSQL included.

## The dependency

- **Package:** `libpg-query` 18.3.0. **Licence:** MIT. **Size:** 1.8 MB unpacked, of which 1.7 MB is `wasm/libpg-query.wasm`. **Dependency:** one, `@pgsql/types` 18.0.0 (MIT, 132 kB of type declarations).
- **No install script:** neither package declares `preinstall`, `install` or `postinstall`. The WebAssembly ships prebuilt, so nothing compiles or downloads at install, and no native binary is involved.
- It was already a root dev dependency, pinned exactly in `package.json` and `pnpm-lock.yaml`. Nothing has used it since PR #601 (issue 584) removed `scripts/database/contract-steps.mjs`.

## Consequences

The check depends on the parser's PostgreSQL major version matching the database's (18). Moving PostgreSQL to a new major version moves `libpg-query` to the same major in the same change. `parsePlPgSQLSync` resolves variable names as PostgreSQL's compiler does, without the catalog, so it cannot compile a body that assigns to a field of a `%ROWTYPE` variable. The check lists such bodies by signature (`UNPARSED`); a listed body still fails if it names the table, escapes a name or runs a query string, and an entry whose body compiles is stale. One such body exists today (`write_cognitive_embedding(jsonb)`).
