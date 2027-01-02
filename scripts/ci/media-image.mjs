import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { imageDigest, mediaImageBuildArgs, stageMediaImage } from "./media-image-context.mjs";

// Run as one owned deploy phase. Wrangler's containers push detaches Docker, which would
// escape the phase's process group. Start Docker directly and keep all children in the group.
async function publishMediaImage(context, worker, wrangler, account) {
  const repository = `${worker}-media`;
  const tag = await imageDigest(context);
  const registry = "registry.cloudflare.com";
  const image = `${registry}/${account}/${repository}:${tag}`;
  const containers = (...args) =>
    JSON.parse(
      execFileSync(wrangler, ["containers", ...args, "--json"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  const catalog = containers("images", "list");
  if (catalog.some(({ name, tags }) => name === repository && tags.includes(tag))) return image;

  // Keep Docker's login outside the context and out of the operator's credential store.
  const config = await mkdtemp(path.join(process.cwd(), "docker-"));
  const docker = (args, input) =>
    execFileSync("docker", ["--config", config, ...args], {
      input,
      stdio: ["pipe", "ignore", "ignore"],
    });
  docker(mediaImageBuildArgs(image, context));
  // Request Wrangler's short-lived credentials only once the image is ready.
  const { username, password } = containers("registries", "credentials", "--push", "--pull");
  assert(username && password, "Media image login unavailable");
  docker(["login", "--password-stdin", "--username", username, registry], password);
  docker(["push", image]);
  return image;
}

if (import.meta.main) {
  const [, , worker, wrangler] = process.argv;
  const context = path.resolve("media-image");
  // End by returning. Node 26 can hang when an uncaught error exits it while a V8 thread waits for
  // this one, which would hold a failed deploy until its limit.
  try {
    await mkdir(context);
    await stageMediaImage(context);
    console.log(
      await publishMediaImage(context, worker, wrangler, process.env.CLOUDFLARE_ACCOUNT_ID),
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
