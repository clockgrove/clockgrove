import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNoSecretValues,
  checkGitTreeSecrets,
  checkRepositorySecrets,
  maskSecretValues,
} from "../../scripts/check-secrets.mjs";

// Construct test values rather than committing secret-shaped bytes or exempting fixtures.
const credential = "ghp_" + "a".repeat(36);

describe("repository secret-value guard", () => {
  it("refuses and masks a guest handle in plain text", () => {
    const text = "guest cgg_" + "A0_-".repeat(8) + " joined";
    expect(() => assertNoSecretValues(text)).toThrow("configuration: secret-shaped value detected");
    expect(maskSecretValues(text, {})).toBe("guest *** joined");
  });

  it("classifies pinned scoped dependency versions without hiding credential bindings", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "clockgrove-dependency-regression-"));
    const packageName = ["@example", "api-key"].join("/");
    const credentialField = ["pass", "word"].join("");
    const manifest = path.join(root, "package.json");
    try {
      execFileSync("git", ["init", "--quiet", root]);
      const groups = [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ];
      const pinned = Object.fromEntries(
        groups.map((group) => [group, { [packageName]: "1.7.15" }]),
      );
      const valid = JSON.stringify(pinned, null, 2);
      await writeFile(manifest, valid);
      await checkRepositorySecrets(root);
      execFileSync("git", ["add", "--", "package.json"], { cwd: root });
      await checkRepositorySecrets(root);
      const tree = execFileSync("git", ["write-tree"], { cwd: root }).toString().trim();
      expect(() => checkGitTreeSecrets(root, tree)).not.toThrow();
      const refused = [
        JSON.stringify({ dependencies: { [packageName]: "private-material" } }),
        JSON.stringify({ dependencies: { [packageName]: "1.7.15-extra" } }),
        JSON.stringify({ dependencies: { [packageName]: "^1.7.15" } }),
        JSON.stringify({ dependencies: { [packageName]: credential } }),
        JSON.stringify({ dependencies: { [credentialField]: "1.7.15" } }),
        JSON.stringify({ ...pinned, [credentialField]: "private-material" }),
        JSON.stringify({ other: { [packageName]: "1.7.15" } }),
        JSON.stringify({ nested: { dependencies: { [packageName]: "1.7.15" } } }),
        JSON.stringify({ dependencies: [{ [packageName]: "1.7.15" }] }),
        valid.slice(0, -1),
        `{"dependencies":${JSON.stringify(pinned.dependencies)},"dependencies":{}}`,
      ];
      for (const source of refused) {
        await writeFile(manifest, source);
        await expect(checkRepositorySecrets(root)).rejects.toThrow(
          "package.json: secret-shaped value detected",
        );
      }
      await writeFile(manifest, valid);
      await writeFile(path.join(root, "other.json"), valid);
      await expect(checkRepositorySecrets(root)).rejects.toThrow(
        "other.json: secret-shaped value detected",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds a credential in the committed tree, the index and untracked files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "clockgrove-secret-regression-"));
    try {
      execFileSync("git", ["init", "--quiet", root]);
      await writeFile(path.join(root, ".hidden"), credential);
      execFileSync("git", ["add", "--", ".hidden"], { cwd: root });
      const tree = execFileSync("git", ["write-tree"], { cwd: root }).toString().trim();
      expect(() => checkGitTreeSecrets(root, tree)).toThrow(
        ".hidden (committed tree): secret-shaped value detected",
      );
      await writeFile(path.join(root, ".hidden"), "safe replacement");
      await expect(checkRepositorySecrets(root)).rejects.toThrow(
        ".hidden (index): secret-shaped value detected",
      );
      execFileSync("git", ["add", "--", ".hidden"], { cwd: root });
      await checkRepositorySecrets(root);
      await writeFile(path.join(root, ".untracked"), "sk-" + "b".repeat(30));
      await expect(checkRepositorySecrets(root)).rejects.toThrow(
        ".untracked: secret-shaped value detected",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("derived values", () => {
  it("distinguishes a strict reference comparison from a credential in the same source map", () => {
    const name = ["sec", "ret"].join("");
    const comparison = `const rotation =\n  ${name} === record.secret ? {} : { previous: record.secret };`;
    const scan = (source) =>
      assertNoSecretValues(
        JSON.stringify({ version: 3, sources: ["rotation.ts"], sourcesContent: [source] }),
        "worker.js.map",
      );
    expect(() => scan(comparison)).not.toThrow();
    for (const line of [`${name} = "private-material";`, `${name} === "private-material";`])
      expect(() => scan(`${comparison}\n${line}`)).toThrow(
        "rotation.ts: secret-shaped value detected",
      );
  });

  it("distinguishes reference comparisons from credential material in source maps", () => {
    const scan = (expression) =>
      assertNoSecretValues(
        JSON.stringify({
          version: 3,
          sources: ["subscriptions.ts"],
          sourcesContent: [`const rotated =\n    secret ${expression} ? {} : { secret };`],
        }),
        "worker.js.map",
      );
    expect(() => scan("=== record.secret")).not.toThrow();
    for (const expression of ['=== "private-material"', '= "private-material"']) {
      expect(() => scan(expression)).toThrow("subscriptions.ts: secret-shaped value detected");
    }
  });

  it("refuses credentials in comparison comments in source and source maps", () => {
    const key = ["API", "KEY"].join("_");
    const source = `const valid = provided === /*\n${key}=private-material\n*/ expected;`;
    const map = JSON.stringify({ version: 3, sources: ["valid.ts"], sourcesContent: [source] });
    for (const [content, location] of [
      [source, "valid.ts"],
      [map, "worker.js.map"],
    ]) {
      expect
        .soft(() => assertNoSecretValues(content, location))
        .toThrow("valid.ts: secret-shaped value detected");
    }
  });

  it("distinguishes a strict reference comparison from embedded credentials in a source map", () => {
    const name = ["sec", "ret"].join("");
    const scan = (source) =>
      assertNoSecretValues(
        JSON.stringify({
          version: 3,
          sources: ["webhookSubscriptions.ts"],
          sourcesContent: [source],
        }),
        "bundle.js.map",
      );
    expect(() =>
      scan(`${name} === record.secret ? {} : { previous: record.secret }`),
    ).not.toThrow();
    for (const operator of ["===", "="])
      expect(() => scan(`${name} ${operator} "private-material"`)).toThrow(
        "webhookSubscriptions.ts: secret-shaped value detected",
      );
  });

  it("passes a secret derived from references by a method call and refuses one carrying material", () => {
    const name = ["sec", "ret"].join("");
    // The Standard Webhooks library strips its prefix this way.
    expect(() =>
      assertNoSecretValues(
        `${name} = ${name}.substring(Webhook.prefix.length);`,
        "node_modules/standardwebhooks/dist/index.js",
      ),
    ).not.toThrow();
    for (const refused of [
      `${name} = ${name}.concat("private-material");`,
      `${name} = decode(${name});`,
      `${name} = ${name}.concat(\`private-material\`);`,
      `${name} = ${name}.concat(other + "private-material");`,
      `${name} = String.fromCharCode(115, 107, 45, 108, 105, 118, 101);`,
      `${name} = bytes.fill(0x7a3f9c2e5b1d);`,
      `${name} = ${name}.slice(6, 12);`,
    ])
      expect(() => assertNoSecretValues(refused, "bundle.js"), refused).toThrow(
        "bundle.js: secret-shaped value detected",
      );
  });

  it("passes a comparison of two references and refuses one against material", () => {
    const name = ["sec", "ret"].join("");
    // The MCP SDK's events extension rotates a webhook secret this way.
    expect(() =>
      assertNoSecretValues(
        `const rotated =\n  ${name} === record.${name} ? {} : { ${name} };\n`,
        "../../../src/ext/events/webhookSubscriptions.ts",
      ),
    ).not.toThrow();
    for (const refused of [
      `const same =\n  ${name} === "private-material";\n`,
      `const same =\n  ${name} === decode(other);\n`,
      `${name} = other;\n${name} == "private-material";\n`,
    ])
      expect(() => assertNoSecretValues(refused, "bundle.ts"), refused).toThrow(
        "bundle.ts: secret-shaped value detected",
      );
  });
});

describe("error-code catalogs", () => {
  // A bundled dependency's API-key error catalog has this shape (issue 167). Entries are
  // built here, so this file never holds the scanned shape itself.
  const entry = (name, text) => `  ${name}: ${JSON.stringify(text)},`;
  const catalog = (...entries) =>
    `export const API_KEY_ERROR_CODES = {\n${entries.join("\n")}\n};\n`;

  it("accepts an API-key error code whose message is an English sentence", () => {
    const source = catalog(
      entry("INVALID_API_KEY", "Invalid API key."),
      entry("FAILED_TO_UPDATE_API_KEY", "Failed to update API key"),
      entry("INVALID_USER_ID_FROM_API_KEY", "The user id from the API key is invalid."),
    );
    expect(() => assertNoSecretValues(source, "worker/cloudflare-entry.js")).not.toThrow();
  });

  it("still refuses a token-shaped value under the same code", () => {
    const token = ["kQ9Zx", "P2mW7", "vR4tY", "6a8f3"].join("");
    const source = catalog(
      entry("INVALID_API_KEY", "Invalid API key."),
      entry("MISSING_API_KEY", token),
    );
    expect(() => assertNoSecretValues(source, "worker/cloudflare-entry.js")).toThrow(
      /secret-shaped value detected/u,
    );
  });

  it("still refuses a catalog value under a credential name or with fewer than three words", () => {
    for (const source of [
      catalog(
        entry("INVALID_API_KEY", "Invalid API key."),
        entry("STRIPE_API_KEY", "Live key for production"),
      ),
      catalog(entry("INVALID_API_KEY", "Invalid key")),
    ])
      expect(() => assertNoSecretValues(source, "worker/cloudflare-entry.js")).toThrow(
        /secret-shaped value detected/u,
      );
  });

  it("still refuses a sentence-shaped key outside a catalog", () => {
    const source = `const settings = {\n${entry("INVALID_API_KEY", "Invalid API key.")}\n  retries: 3,\n};\n`;
    expect(() => assertNoSecretValues(source, "settings.ts")).toThrow(
      /secret-shaped value detected/u,
    );
  });
});
