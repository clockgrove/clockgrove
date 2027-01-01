/** The connection never opened or PostgreSQL explicitly rejected the statement.
 * A broken connection after dispatch cannot establish this. */
export class PostgreSqlStatementRefused extends Error {}
