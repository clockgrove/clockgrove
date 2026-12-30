import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkRepositorySecrets } from "./check-secrets.mjs";

const allowedLicenses = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "MIT-0",
  "CC0-1.0",
  // Owner decision 2026-11-16 (#364): same permissive attribution family as CC-BY-4.0, needed for
  // spdx-exceptions, the data of the maintained spdx-expression-parse the pack SDK checks licences with.
  "CC-BY-3.0",
  "CC-BY-4.0",
  "Python-2.0",
  "BlueOak-1.0.0",
  "Unlicense",
  "LGPL-3.0-or-later",
  // For @audio/encode-mp3's LAME, taken under LGPL-3.0 terms.
  // The owner approved LGPL components for the media factory (2026-12-23, #2064).
  // For published packages, each approved dependency must remain unmodified and separately
  // replaceable with its licence text. Approval applies only to the packages listed here.
  // create-clockgrove (2026-12-24, #2110): @audio/encode-mp3, libheif-js and mpg123-decoder.
  // @clockgrove/media-factory (2026-12-28, #2857): @audio/encode-mp3, libheif-js,
  // mpg123-decoder and codec-parser.
  "LGPL-2.0-or-later",
  "MPL-2.0",
]);
// Licences a person verified for packages whose registry metadata declares none, keyed by exact
// name@version and backed by the upstream licence file. Another version of the same package is
// unlicensed again until someone re-verifies it. The expression still goes through the allowlist.
const verifiedLicenses = new Map();
// Registry licences a person corrected from the upstream sources, keyed by exact name@version. The
// correction applies only while the registry still declares exactly `declared`; any other value, or
// another version, is read as declared again. The corrected expression still goes through the allowlist.
export const correctedLicenses = new Map([
  [
    "libheif-js@1.23.7",
    {
      declared: "LGPL-3.0",
      license: "LGPL-3.0-or-later",
      evidence:
        "The package's LICENSE is the LGPL-3.0 text; libheif's source headers grant \"either version 3 of the License, or (at your option) any later version\" (https://github.com/strukturag/libheif/blob/master/libheif/heif.h).",
    },
  ],
]);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Advisories a person reviewed and accepted until a date, keyed by exact `name@version` and the
// advisory's GHSA id, each with why it does not apply here and the evidence. Another locked version,
// another advisory or a day after `until` fails the scan again, so an entry is a deadline to
// re-review, not a standing suppression.
export const acceptedAdvisories = new Map([
  [
    "picomatch@4.0.7 GHSA-fc5q-39xc-vjpf",
    {
      until: "2026-12-17",
      reason:
        "A ReDoS needs an attacker-chosen glob pattern. picomatch is locked only for build and test tools (vite, vitest, tinyglobby, fdir, dependency-cruiser, @rolldown/plugin-babel), which match patterns the repository writes. 4.0.7 is the newest release, so no fixed version can be locked yet.",
      evidence: "https://github.com/advisories/GHSA-fc5q-39xc-vjpf",
    },
  ],
]);
const advisoryId = (advisory) =>
  String(advisory.url ?? "")
    .split("/")
    .pop();
// The advisories in npm's bulk answer (`{ name: [advisory] }`) that no entry of `accepted` covers on
// `today` (YYYY-MM-DD, UTC) for every locked version of that package. An advisory names its GHSA id
// as the last segment of its `url`.
export function openAdvisories(
  advisories,
  versions,
  { accepted = acceptedAdvisories, today = new Date().toISOString().slice(0, 10) } = {},
) {
  const open = {};
  for (const [name, list] of Object.entries(advisories)) {
    for (const advisory of list) {
      const id = advisoryId(advisory);
      const locked = versions[name] ?? [];
      const covered =
        locked.length > 0 &&
        locked.every((version) => {
          const entry = accepted.get(`${name}@${version} ${id}`);
          return (
            entry !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(entry.until) && today <= entry.until
          );
        });
      if (!covered) (open[name] ??= []).push(advisory);
    }
  }
  return open;
}
export async function checkDependencyPolicy(directory) {
  const manifests = ["package.json"];
  const { readdir } = await import("node:fs/promises");
  for (const parent of ["apps", "packages"]) {
    for (const entry of await readdir(path.join(directory, parent))) {
      const name = `${parent}/${entry}/package.json`;
      try {
        await readFile(path.join(directory, name));
        manifests.push(name);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  for (const name of manifests) {
    const manifest = JSON.parse(await readFile(path.join(directory, name), "utf8"));
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [dependency, version] of Object.entries(manifest[field] ?? {})) {
        assert(
          /^(?:workspace:\*|(?:npm:(?:@[^/]+\/)?[^@]+@)?\d+\.\d+\.\d+)$/u.test(version),
          `${name}: dependency policy requires exact stable version: ${dependency}`,
        );
      }
    }
  }
}
// The SBOM licence entries of the locked component `key` (name@version), from its registry
// metadata: the SPDX `license` string, or its exact correction in `correctedLicenses`; else npm's legacy `licenses` array, whose types all apply
// (one AND expression), so the allowlist fails closed: the list says which licences the package is
// under, not that a user may choose one; else the verified record for exactly that key. A malformed
// array (empty, or an entry whose type is not one SPDX identifier) declares nothing.
export function componentLicenses(
  key,
  metadata,
  verified = verifiedLicenses,
  corrected = correctedLicenses,
) {
  // A correction is a review of one exact version's declaration: another version of that package,
  // or the same version declaring something else, fails until someone reviews it again, whatever
  // licence the registry now names.
  const name = key.slice(0, key.lastIndexOf("@"));
  const correction = corrected.get(key);
  const reviewed = [...corrected.keys()].filter(
    (corrected) => corrected.slice(0, corrected.lastIndexOf("@")) === name,
  );
  // The version is compared first and decides alone: an unreviewed version fails whatever its
  // `license` or `licenses` fields say, or when both are missing.
  if (reviewed.length > 0 && (correction === undefined || correction.declared !== metadata.license))
    throw new Error(
      `${key}: license correction reviewed only for ${reviewed.join(", ")} declaring ${reviewed.map((reviewedKey) => corrected.get(reviewedKey).declared).join(", ")}; review this version`,
    );
  if (metadata.license) return [{ expression: correction ? correction.license : metadata.license }];
  const legacy = metadata.licenses;
  if (
    Array.isArray(legacy) &&
    legacy.length > 0 &&
    legacy.every(
      (entry) =>
        typeof entry?.type === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9.+-]*$/u.test(entry.type) &&
        !spdxOperators.includes(entry.type),
    )
  )
    return [{ expression: legacy.map((entry) => entry.type).join(" AND ") }];
  const record = verified.get(key);
  return record ? [{ expression: record.license, acknowledgement: "concluded" }] : [];
}
export function checkLicense(license, component) {
  assert(
    typeof license === "string" && license.length > 0,
    `${component}: missing dependency license`,
  );
  assert(licenseAllowed(license), `${component}: license outside allowlist: ${license}`);
}
// Evaluates an SPDX license expression (SPDX 3.0.1, Annex on license expressions) against the
// allowlist: OR is satisfied by any alternative, AND needs every operand, AND binds tighter than OR,
// parentheses group. An operator is all upper case or all lower case.
// `X WITH exception` is refused: the allowlist names no exceptions, so none is approved. Anything
// that does not parse (mixed-case operators, unbalanced parentheses, prose) fails closed.
function licenseAllowed(license) {
  const tokens = (license.match(/\(|\)|[^\s()]+/gu) ?? []).map(operatorCase);
  let at = 0;
  const or = () => {
    let allowed = and();
    while (tokens[at] === "OR") {
      at += 1;
      allowed = and() || allowed;
    }
    return allowed;
  };
  const and = () => {
    let allowed = term();
    while (tokens[at] === "AND") {
      at += 1;
      allowed = term() && allowed;
    }
    return allowed;
  };
  const term = () => {
    const token = tokens[at++];
    if (token === "(") {
      const allowed = or();
      if (tokens[at++] !== ")") throw new Error("unbalanced");
      return allowed;
    }
    if (token === undefined || token === ")" || spdxOperators.includes(token))
      throw new Error("operand expected");
    if (tokens[at] === "WITH") {
      at += 2;
      if (tokens[at - 1] === undefined) throw new Error("exception expected");
      return false;
    }
    return allowedLicenses.has(token);
  };
  try {
    return or() && at === tokens.length;
  } catch {
    return false;
  }
}
// The repository provenance inventory (parent plan §2.3, issue 845): every path that is not original
// Clockgrove work, with its source, SPDX license expression and reason. Third-party npm
// dependencies stay in the SBOM below, which `dependencies.producer` names.
const provenanceFile = "provenance.json";
const spdxOperators = ["AND", "OR", "WITH"];
const operatorCase = (token) => (/^(?:and|or|with)$/u.test(token) ? token.toUpperCase() : token);
// Identifiers joined by AND, OR or WITH; parentheses are not checked for balance.
function spdxExpression(license) {
  const tokens = license.replace(/[()]/gu, " ").split(/\s+/u).filter(Boolean).map(operatorCase);
  return (
    tokens.length % 2 === 1 &&
    tokens.every((token, index) =>
      index % 2
        ? spdxOperators.includes(token)
        : !spdxOperators.includes(token) && /^[A-Za-z0-9][A-Za-z0-9.+-]*$/u.test(token),
    )
  );
}

// Problems of `inventory`; `present(name)` says whether a repository-relative path is in the
// checkout (a file, or a directory holding one).
export function provenanceProblems(inventory, present) {
  const problems = [];
  const text = (value) => typeof value === "string" && value.trim().length > 0;
  const producer = inventory?.dependencies?.producer;
  if (!text(inventory?.dependencies?.inventory))
    problems.push(`${provenanceFile}: dependencies.inventory must name the SBOM`);
  if (!text(producer) || !present(producer))
    problems.push(`${provenanceFile}: dependencies.producer ${producer} is not in the checkout`);
  if (!Array.isArray(inventory?.entries)) {
    problems.push(`${provenanceFile}: entries must be a list, empty when nothing is reused`);
    return problems;
  }
  inventory.entries.forEach((entry, index) => {
    const at = `${provenanceFile}: entries[${index}]`;
    for (const field of ["path", "source", "license", "reason"])
      if (!text(entry?.[field])) problems.push(`${at}: missing ${field}`);
    const name = entry?.path;
    if (text(name)) {
      if (name !== path.posix.normalize(name) || /^(?:\/|\.\.?(?:\/|$))|\/$/u.test(name))
        problems.push(`${at}: ${name} is not a normalized repository-relative path`);
      else if (!present(name)) problems.push(`${at}: ${name} is not in the checkout`);
    }
    const license = entry?.license;
    if (text(license) && !spdxExpression(license))
      problems.push(`${at}: license ${license} is not an SPDX expression`);
  });
  return problems;
}

// Checks the inventory against the checkout: tracked or untracked, not ignored, and on disk.
export function checkProvenanceInventory(directory) {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: directory, maxBuffer: 32 * 1024 * 1024 },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const present = (name) =>
    existsSync(path.join(directory, name)) &&
    listed.some((file) => file === name || file.startsWith(`${name}/`));
  const problems = provenanceProblems(
    JSON.parse(readFileSync(path.join(directory, provenanceFile), "utf8")),
    present,
  );
  if (problems.length) throw new Error(`provenance inventory:\n${problems.join("\n")}`);
}
const execute = promisify(execFile);
// A registry response that stalls mid-transfer is abandoned after 15 s without progress, rather
// than holding the attempt open for the whole minute. Each curl makes one attempt: curl's own retry
// cannot rewind stdout, so it concatenated a partial body with its retry (#691); readRegistry
// retries with a fresh buffer instead.
const registryCurlOptions = [
  "--fail",
  "--silent",
  "--show-error",
  "--connect-timeout",
  "15",
  "--speed-limit",
  "1",
  "--speed-time",
  "15",
  "--max-time",
  "60",
];
// curl exit statuses that mean the registry or the network did not answer in time: 5, 6 and 7
// (proxy, host or connection), 16 and 92 (HTTP/2), 18 (partial transfer), 28 (timeout), 35 (TLS
// handshake), 52 (empty reply), 55 and 56 (send or receive failure). With --fail, 22 is an HTTP
// error status; of those only 408, 429 and 5xx are transient.
const transientCurlStatuses = new Set([5, 6, 7, 16, 18, 28, 35, 52, 55, 56, 92]);
const transientHttpStatus = /returned error: (?:408|429|5\d\d)\b/u;
// curl's own reason is on stderr; the child-process message only repeats the command line.
const curlReason = (error) =>
  (String(error?.stderr ?? "").trim() || String(error?.message ?? error).trim())
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
const isTransient = (error) =>
  error instanceof SyntaxError ||
  transientCurlStatuses.has(error?.code) ||
  (error?.code === 22 && transientHttpStatus.test(String(error.stderr)));
// Reads and parses one registry answer. A transport failure, a timeout, a 408, 429 or 5xx, or a
// body that does not parse is retried after 2, 4, 8 and 16 s: the same five attempts as the curl
// retries this replaced, within their 300 s ceiling, with about 30 s of backoff for a blip to
// clear. Then it reports the registry, not the package, as the failure. Any other failure (a 404 or
// other 4xx, curl missing or misused, an answer too large) is permanent and fails at once.
export async function readRegistry(
  url,
  { subject, input, curlOptions = registryCurlOptions, attempts = 5, delayMs = 2000 } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1)
      await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** (attempt - 2)));
    try {
      const pending = execute("curl", [...curlOptions, url], { maxBuffer: 32 * 1024 * 1024 });
      // A curl that fails before reading its input closes the pipe; its exit status reports that.
      pending.child.stdin.on("error", () => {});
      pending.child.stdin.end(input);
      const { stdout } = await pending;
      return JSON.parse(stdout);
    } catch (error) {
      if (!isTransient(error))
        throw new Error(`registry read failed: ${subject} at ${url}: ${curlReason(error)}`, {
          cause: error,
        });
      lastError = error;
    }
  }
  throw new Error(`registry unavailable: ${subject} at ${url}: ${curlReason(lastError)}`, {
    cause: lastError,
  });
}
export async function lockedComponents(
  directory,
  { registryUrl = "https://registry.npmjs.org", delayMs } = {},
) {
  const lock = await readFile(path.join(directory, "pnpm-lock.yaml"), "utf8");
  const section = lock.split("\npackages:\n").at(-1)?.split("\nsnapshots:\n")[0];
  assert(section, "workspace lockfile package inventory missing");
  const keys = [...section.matchAll(/^ {2}['"]?([^\s'"]+@[^\s'"]+)['"]?:\n/gmu)].map(
    (match) => match[1],
  );
  const components = [];
  for (let offset = 0; offset < keys.length; offset += 8) {
    const batch = await Promise.all(
      keys.slice(offset, offset + 8).map(async (key) => {
        const at = key.lastIndexOf("@");
        const name = key.slice(0, at);
        const version = key.slice(at + 1);
        const metadata = await readRegistry(
          `${registryUrl}/${encodeURIComponent(name)}/${version}`,
          { subject: key, delayMs },
        );
        assert.equal(metadata.name, name);
        assert.equal(metadata.version, version);
        return {
          type: "library",
          "bom-ref": key,
          name,
          version,
          purl: `pkg:npm/${name.startsWith("@") ? `%40${name.slice(1)}` : name}@${version}`,
          licenses: componentLicenses(key, metadata),
        };
      }),
    );
    components.push(...batch);
  }
  assert(components.length > 0, "workspace dependency inventory is empty");
  return components;
}
// A scope names which checks run (CLOCKGROVE_SUPPLY_CHAIN_SCOPE, default "all"). The "tree" checks read
// only the working tree: dependency policy, secrets and provenance, which `pnpm check` also runs.
// "licenses" adds the licence allowlist and SBOM, which read the registry; nightly Qualification records it, so a
// new advisory does not fail the evidence run. "advisories" is the advisory lookup alone: the nightly
// scan that keeps one issue open. A release candidate (a dispatched Quality run) and a pull request
// that changes the lockfile (scripts/ci/change-checks.mjs) run "all".
export const supplyChainScopes = {
  all: ["tree", "licenses", "advisories"],
  // The working-tree checks alone: the committed Quality workflow's pull-request share still sets it
  // until the issue 725 workflow hand-over lands, so it stays accepted.
  tree: ["tree"],
  licenses: ["tree", "licenses"],
  advisories: ["advisories"],
};
export async function verifySupplyChain(
  directory = root,
  output = process.env.CI_EVIDENCE_DIR,
  scope = process.env.CLOCKGROVE_SUPPLY_CHAIN_SCOPE || "all",
  { registryUrl = "https://registry.npmjs.org", delayMs } = {},
) {
  assert(Object.hasOwn(supplyChainScopes, scope), `unknown supply-chain scope: ${scope}`);
  const parts = supplyChainScopes[scope];
  // Every scope writes supply-chain.json, so the evidence directory is made here, not by one check.
  if (output) await mkdir(output, { recursive: true });
  const failures = [];
  const run = async (name, operation) => {
    try {
      await operation();
      console.log(`${name}: passed`);
    } catch (error) {
      failures.push(name);
      console.error(`${name}: ${error.message}`);
    }
  };
  if (parts.includes("tree")) {
    await run("dependency policy", () => checkDependencyPolicy(directory));
    await run("complete-tree secrets", () => checkRepositorySecrets(directory));
    await run("provenance inventory", () => checkProvenanceInventory(directory));
  }
  for (const [part, skipped] of [
    ["licenses", "license allowlist and SBOM"],
    ["advisories", "dependency vulnerabilities"],
  ])
    if (!parts.includes(part)) console.log(`${skipped}: skipped (${scope} scope)`);
  if (parts.includes("licenses") || parts.includes("advisories"))
    await run("locked components", async () => {
      const components = await lockedComponents(directory, { registryUrl, delayMs });
      if (parts.includes("licenses"))
        await run("license allowlist and SBOM", async () => {
          const sbom = { bomFormat: "CycloneDX", specVersion: "1.6", version: 1, components };
          if (output)
            await writeFile(path.join(output, "sbom.json"), JSON.stringify(sbom, null, 2));
          await run("license allowlist", async () => {
            const errors = [];
            for (const component of components) {
              try {
                checkLicense(component.licenses[0]?.expression, component["bom-ref"]);
              } catch (error) {
                errors.push(error.message);
              }
            }
            if (output)
              await writeFile(
                path.join(output, "licenses.json"),
                JSON.stringify({ allowed: [...allowedLicenses], errors }),
              );
            assert.equal(errors.length, 0, errors.join("; "));
          });
        });
      if (parts.includes("advisories"))
        await run("dependency vulnerabilities", async () => {
          const versions = {};
          for (const { name, version } of components) {
            versions[name] ??= [];
            versions[name].push(version);
          }
          const advisories = await readRegistry(
            `${registryUrl}/-/npm/v1/security/advisories/bulk`,
            {
              subject: "the bulk advisory lookup",
              delayMs,
              input: JSON.stringify(versions),
              curlOptions: [
                ...registryCurlOptions,
                // The bulk advisory lookup answers for the whole lockfile at once, so it gets longer.
                "--speed-time",
                "60",
                "--max-time",
                "180",
                "--header",
                "Content-Type: application/json",
                "--data-binary",
                "@-",
              ],
            },
          );
          if (output)
            await writeFile(
              path.join(output, "vulnerabilities.json"),
              JSON.stringify(advisories, null, 2),
            );
          const open = openAdvisories(advisories, versions);
          assert.equal(
            Object.keys(open).length,
            0,
            "dependency vulnerability scan: advisories found; inspect vulnerabilities.json",
          );
          for (const [name, list] of Object.entries(advisories))
            for (const advisory of list)
              console.log(
                `dependency vulnerabilities: accepted ${name} ${advisoryId(advisory)} (acceptedAdvisories)`,
              );
          console.log(`dependency vulnerabilities: passed; ${components.length} locked components`);
        });
    });
  if (output)
    await writeFile(
      path.join(output, "supply-chain.json"),
      JSON.stringify({
        failures,
        lockfileDigest: createHash("sha256")
          .update(await readFile(path.join(directory, "pnpm-lock.yaml")))
          .digest("hex"),
      }),
    );
  assert.equal(failures.length, 0, `supply-chain failures: ${failures.join(", ")}`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await verifySupplyChain();
