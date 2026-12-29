import { withHyperdrivePostgreSqlClient } from "./hyperdrive-postgres.js";
import { type PlayerMediaEnvironment, playerBucket } from "./player-media-intake.js";
import { sweepPlayerMedia } from "./player-media-store.js";

/** Recovery continues even after uploads are disabled or the originating world is gone. */
export async function recoverPlayerMedia(
  env: PlayerMediaEnvironment & { HYPERDRIVE?: { connectionString: string } | undefined },
) {
  const connection = env.HYPERDRIVE?.connectionString;
  if (!connection) return;
  const storage = playerBucket(env);
  await withHyperdrivePostgreSqlClient(connection, (client) =>
    sweepPlayerMedia((run) => run(client), storage),
  );
}
