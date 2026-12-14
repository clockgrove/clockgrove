# ADR: PostgreSQL's parser reads the schema for the membership check

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 13, 2026  
**Accepted baseline:** implementation Waves 0–9 (`scripts/check-membership-in-force.mjs`)  
**Scope:** Repository checks that read `db/schema/*.sql` (issue 1213)

---

## Decision

`scripts/check-membership-in-force.mjs` reads `db/schema` through `libpg-query` 18.3.0 (root dev dependency): PostgreSQL 18's own parser (libpg_query) compiled to WebAssembly. It uses `parseSync` for each file, every SQL function's body and each SQL text inside a PL/pgSQL body, `parsePlPgSQLSync` for every PL/pgSQL body, and `scanSync` to split a PL/pgSQL assignment. The check walks the parse trees rather than the text, so comments and string contents never count as code, and an escaped name counts as the name. Anything the parser refuses fails the check: a file, or any function body.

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
