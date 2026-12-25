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

// A signature a store or CDN reads from an address, wherever it stands: a page may keep the query apart.
const SIGNATURE = /\bX-(?:Amz|Goog)-(?:Signature|Credential|Security-Token)=[\w%]/iu;
// An address up to its closing quote, bracket or space.
const ADDRESS = /\b(?:https?|wss?):\/\/(?:(?!\)[;,}\s])[^\s"'`<>\\])+/giu;
const CREDENTIAL_NAME =
  "(?:sig|signature|token|ticket|key|apikey|secret|password|pwd|auth|jwt|credential|policy)";
const CREDENTIAL_PARAMETER = new RegExp(
  `[?&#;][\\w-]{0,40}${CREDENTIAL_NAME}=[\\w%.~+/=-]{8,}`,
  "iu",
);
const CREDENTIAL_FIELD = new RegExp(
  `${CREDENTIAL_NAME}["']?\\s*[:=]\\s*["'\`](?=[\\w-]*\\d)(?=[\\w-]*[a-z])[\\w-]{20,}["'\`]`,
  "iu",
);
// A long run of mixed case and digits is a key someone was given, not a name someone chose.
const OPAQUE = /(?<![\w-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{20,}/u;
const OPAQUE_HEX = /(?<![\w-])[0-9a-f]{32,}(?![\w-])/iu;
// Public assets carry such names too: a font, a style sheet or a script by its hash.
const ASSET_PATH = /\.(?:woff2?|ttf|otf|css|m?js)$/iu;

/** Whether an address opens something by itself: a password, a signature or a key is part of it. */
function opensSomething(address) {
  const [, host, where, rest] = /^\w+:\/\/([^/?#]*)([^?#]*)(.*)$/su.exec(address);
  return (
    /:[^@]+@/u.test(host) ||
    CREDENTIAL_PARAMETER.test(rest) ||
    OPAQUE.test(rest) ||
    OPAQUE_HEX.test(rest) ||
    (!ASSET_PATH.test(where) && OPAQUE.test(where))
  );
}

/**
 * What in `text` must not be public, in words that never quote it; undefined when nothing is found.
 * It reads the text as written and as a page would, its HTML and JavaScript escapes undone.
 */
function mustNotBePublic(text) {
  const read = text
    .replace(/\\u([0-9a-f]{4})|\\x([0-9a-f]{2})|&#x([0-9a-f]{1,4});/giu, (_, ...hex) =>
      String.fromCharCode(Number.parseInt(hex.slice(0, 3).find(Boolean), 16)),
    )
    .replace(/&#(\d{1,5});/gu, (_, code) => String.fromCharCode(Number(code)))
    .replaceAll("&amp;", "&")
    .replaceAll("\\/", "/");
  if (hasSecretShape(text) || hasSecretShape(read) || CREDENTIAL_FIELD.test(read))
    return "a secret-shaped value";
  if (SIGNATURE.test(read) || (read.match(ADDRESS) ?? []).some(opensSomething))
    return "an address that opens something by itself";
  return undefined;
}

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
    const { ui, withheld } = access(declared, app.allow);
    const uri = `ui://${app.package.replace(/^@/u, "")}/${app.version}/app.html`;
    // Anyone who reaches `/mcp` reads all of these. `tools` are the world's own names by now.
    const readable = {
      [declared.html]: html.toString("utf8"),
      "mcpApp.title": declared.title,
      "mcpApp.description": declared.description ?? "",
      "mcpApp.csp": Object.values(ui.csp ?? {})
        .flat()
        .join(" "),
      "its ui:// address": uri,
    };
    for (const [where, text] of Object.entries(readable)) {
      const found = mustNotBePublic(text);
      if (found) refuse(app, `${where} holds ${found}`);
    }
    return {
      html,
      withheld,
      version: app.version,
      entry: {
        package: app.package,
        uri,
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
