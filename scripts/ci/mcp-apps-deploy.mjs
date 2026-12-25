// The deploy's part of a world's MCP Apps (docs/protocols/mcp/apps.md): it reads each package the
// environment's `mcpApps` names from the tarball the world keeps, refuses what the world cannot
// serve before anything is applied, publishes the HTML and names it in the Worker's `MCP_APPS`.
// Nothing in a package is run or unpacked to disk.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { mcpAppDeclaration } from "../../infra/mcp-apps-schema.ts";
import { hasSecretShape } from "../check-secrets.mjs";

// Engineering decision: a Worker holds the whole file for each read, so it stays far below the
// Worker's memory; a bundled single-file app is some hundreds of KB.
const MAX_HTML_BYTES = 2 * 1024 * 1024;
// Cloudflare allows 5 KB for one Worker variable; over it, Wrangler refuses the whole publication.
const MAX_SETTING_BYTES = 5_000;

/** Where a world keeps an app: the file `npm pack` makes, under the name it gives it. */
export const mcpAppFile = (name, version) =>
  `deploy/mcp-apps/${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;

const refuse = (app, reason) => {
  throw new assert.AssertionError({ message: `mcp app ${app.package}: ${reason}` });
};

function readMember(app, file, member) {
  try {
    const bytes = execFileSync("tar", ["-xzOf", file, `package/${member}`], {
      maxBuffer: MAX_HTML_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (bytes.length > 0) return bytes;
  } catch (error) {
    if (error.code === "ENOBUFS") refuse(app, `${member} is over ${MAX_HTML_BYTES} bytes`);
  }
  return refuse(app, `its package holds no ${member}`);
}

function readDeclaration(app, file) {
  let manifest;
  try {
    manifest = JSON.parse(readMember(app, file, "package.json").toString("utf8"));
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    refuse(app, "its package.json is not valid JSON");
  }
  if (manifest?.name !== app.package || manifest.version !== app.version)
    refuse(app, `${path.basename(file)} holds another package or version`);
  const declared = mcpAppDeclaration.safeParse(manifest.mcpApp);
  if (!declared.success)
    refuse(
      app,
      `its package.json declares no usable app: ${declared.error.issues
        .map(({ path: at, message }) => `${["mcpApp", ...at].join(".")}: ${message}`)
        .join("; ")}`,
    );
  return declared.data;
}

/** What the app asks for, split into what the owner allows and what they do not. */
function access(asked, allow) {
  const ui = {};
  const withheld = [];
  for (const [kind, domains] of Object.entries(asked.csp ?? {})) {
    const passed = domains.filter((domain) => allow?.csp?.[kind]?.includes(domain));
    if (passed.length > 0) ui.csp = { ...ui.csp, [kind]: passed };
    for (const domain of domains) if (!passed.includes(domain)) withheld.push(`${kind} ${domain}`);
  }
  for (const permission of Object.keys(asked.permissions ?? {}))
    if (allow?.permissions?.[permission]) ui.permissions = { ...ui.permissions, [permission]: {} };
    else withheld.push(permission);
  return { ui, withheld };
}

/**
 * The guest tools the world's `/mcp` lists. It lists them only when it serves private games: the
 * pack declares a visitor policy and the Worker binds their Durable Object.
 */
async function worldGuestTools(directory, wrangler) {
  const bound = (wrangler.durable_objects?.bindings ?? []).some(
    ({ name }) => name === "PRIVATE_GAME_DO",
  );
  if (!bound) return [];
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { hostedPrivateGameDefinition } = await import(
    "../../apps/runtime/local/hosted-fixture.ts"
  );
  if (!(await hostedPrivateGameDefinition(directory))) return [];
  const { guestTools } = await import("../../apps/runtime/src/guest-tools/index.ts");
  return guestTools.flatMap(({ names }) => names);
}

/**
 * The apps the environment names, checked and ready to publish; none when it names none. A refusal
 * names the package and what is wrong with it.
 */
export async function readMcpApps(config, directory, wrangler) {
  const named = config.mcpApps ?? [];
  if (named.length === 0) return [];
  const served = await worldGuestTools(directory, wrangler);
  const linked = new Map();
  const apps = named.map((app) => {
    const relative = mcpAppFile(app.package, app.version);
    const file = path.join(directory, relative);
    // A link could name any file of the deploy's machine.
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile())
      refuse(app, `the world holds no file ${relative}`);
    const declared = readDeclaration(app, file);
    for (const tool of declared.tools) {
      if (!served.includes(tool))
        refuse(app, `it names the tool ${tool}, which this world has not`);
      if (linked.has(tool)) refuse(app, `${linked.get(tool)} is already linked from ${tool}`);
      linked.set(tool, app.package);
    }
    const html = readMember(app, file, declared.html);
    if (hasSecretShape(html.toString("utf8")))
      refuse(app, `${declared.html} holds a secret-shaped value`);
    const { ui, withheld } = access(declared, app.allow);
    return {
      html,
      withheld,
      version: app.version,
      entry: {
        package: app.package,
        uri: `ui://${app.package.replace(/^@/u, "")}/${app.version}/app.html`,
        title: declared.title,
        ...(declared.description && { description: declared.description }),
        tools: declared.tools,
        html: createHash("sha256").update(html).digest("hex"),
        ui,
      },
    };
  });
  const bytes = Buffer.byteLength(mcpAppVariables(apps).MCP_APPS);
  assert(
    bytes <= MAX_SETTING_BYTES,
    `mcpApps: the apps' declarations take ${bytes} bytes of the ${MAX_SETTING_BYTES} one Worker variable holds; include fewer apps`,
  );
  return apps;
}

/** The Worker's `MCP_APPS`, always written, so a file with `keep_vars` keeps no app since removed. */
export const mcpAppVariables = (apps) => ({
  MCP_APPS: apps.length > 0 ? JSON.stringify(apps.map(({ entry }) => entry)) : "",
});

/** What an owner is told of each app: where it appears, what it may reach and what it may not. */
export const mcpAppsReport = (apps) =>
  apps.map(({ version, withheld, entry: { package: name, uri, tools, ui } }) => ({
    package: name,
    version,
    uri,
    tools,
    allowed: ui,
    withheld,
  }));

/** Publishes each app's HTML by its sha256, so a rollback serves the earlier version's app. */
export async function publishMcpApps(phase, executable, bucket, work, apps, explain) {
  for (const { html, entry } of apps) {
    const file = path.join(work, `mcp-app-${entry.html}.html`);
    await writeFile(file, html);
    await phase(
      "Wrangler MCP app publication",
      executable,
      [
        "r2",
        "object",
        "put",
        `${bucket}/mcp-apps/${entry.html}.html`,
        "--file",
        file,
        "--content-type",
        "text/html",
        "--remote",
      ],
      { explain },
    );
  }
}
