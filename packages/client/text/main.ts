import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { decodeBrowserScope } from "../src/index.js";
import { runTextClient, TEXT_CLIENT_HELP } from "./text-client.js";

const USAGE = `Usage: pnpm text-client --tenant <id> --world <id> --timeline <id> --space <id> [--origin <url>] [--credential <credential>]

Connects to a running world and prints its scene. \`pnpm dev:world\` prints what to pass on its ready
line: the origin (http://127.0.0.1:8787 by default), the scope's ids and a credential. The credential
may come from the CLOCKGROVE_CREDENTIAL environment variable instead; it is never printed.

${TEXT_CLIENT_HELP}
`;

export async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      origin: { type: "string", default: "http://127.0.0.1:8787" },
      credential: { type: "string" },
      tenant: { type: "string" },
      world: { type: "string" },
      timeline: { type: "string" },
      space: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const token = values.credential ?? process.env.CLOCKGROVE_CREDENTIAL;
  if (!token || !values.tenant || !values.world || !values.timeline || !values.space) {
    process.stderr.write(USAGE);
    return 2;
  }
  const lines = createInterface({ input: process.stdin, terminal: false });
  const client = await runTextClient({
    origin: values.origin,
    credential: async () => token,
    scope: decodeBrowserScope({
      tenantId: values.tenant,
      worldId: values.world,
      timelineId: values.timeline,
      spaceId: values.space,
    }),
    input: lines,
    output: process.stdout,
  });
  await client.done;
  lines.close();
  await client.stop();
  return 0;
}
