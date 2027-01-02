// CREATE DATABASE ... TEMPLATE copies the contents but omits database settings.
export const worldQuerySetting = "jit=off";

const identifier = (name) => `"${name.replaceAll('"', '""')}"`;

export function worldDatabaseSettings(database) {
  return `ALTER DATABASE ${identifier(database)} SET ${worldQuerySetting}`;
}

// CREATE DATABASE must run outside a transaction, separately from ALTER DATABASE.
export async function copyWorldDatabase(execute, database, template) {
  await execute(`CREATE DATABASE ${identifier(database)} TEMPLATE ${identifier(template)}`);
  await execute(worldDatabaseSettings(database));
}
