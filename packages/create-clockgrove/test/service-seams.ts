import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A module hook (for `node --import`) under which the packed CLI's `./publish.mjs` import gets
 * `publishWorld` with the API base URL and remote from CLOCKGROVE_TEST_API and
 * CLOCKGROVE_TEST_REMOTE added as its services. The CLI's call and all other packed code are unchanged.
 */
export async function writeServiceSeams(scratch: string): Promise<string> {
  const shim = pathToFileURL(path.join(scratch, "publish-seams.mjs")).href;
  await writeFile(
    new URL(shim),
    `const cli = new URL(import.meta.url).searchParams.get("cli");
const packed = await import(new URL("./publish.mjs", cli).href);
const { GitHubPublisher } = await import(new URL("./github.mjs", cli).href);
export const { githubName, publishingToken } = packed;
export const publishWorld = (options, services) =>
  packed.publishWorld(options, {
    ...services,
    api: new GitHubPublisher(options.token, { baseUrl: process.env.CLOCKGROVE_TEST_API }),
    remoteUrl: process.env.CLOCKGROVE_TEST_REMOTE,
  });
`,
  );
  const hook = path.join(scratch, "publish-hook.mjs");
  await writeFile(
    hook,
    `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./publish.mjs" && context.parentURL?.endsWith("/bin/cli.mjs"))
      return {
        url: ${JSON.stringify(shim)} + "?cli=" + encodeURIComponent(context.parentURL),
        shortCircuit: true,
      };
    return next(specifier, context);
  },
});
`,
  );
  return hook;
}
