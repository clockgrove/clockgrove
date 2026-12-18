import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { marked } from "marked";
import { parseFragment } from "parse5";
import { parseSrcset } from "srcset";

const repository = "https://github.com/clockgrove/clockgrove";

function checkMetadata(manifest, directory) {
  const { description, keywords, author } = manifest;
  // The npm page requirements in #1574 apply to both workspace and staged manifests.
  assert.match(description, /^[^.?!\n]+\.$/u);
  assert.ok(description.length <= 120, "npm description exceeds 120 characters");
  assert.ok(
    Array.isArray(keywords) && keywords.length >= 5 && keywords.length <= 10,
    "Expected 5–10 npm keywords",
  );
  assert.equal(new Set(keywords).size, keywords.length, "Duplicate npm keyword");
  for (const keyword of keywords) assert.match(keyword, /\S/u);
  assert.equal(manifest.homepage, `${repository}/tree/main/${directory}#readme`);
  assert.equal(manifest.repository?.type, "git");
  assert.equal(manifest.repository?.url, `git+${repository}.git`);
  assert.equal(manifest.repository?.directory, directory);
  assert.equal(manifest.bugs?.url, `${repository}/issues`);
  assert.equal(manifest.license, "MIT");
  assert.match(typeof author === "string" ? author : author?.name, /Clockgrove/u);
  assert.equal(manifest.engines?.node, ">=24.21.0");
}

function checkLinks(node, name) {
  for (const { name: attribute, value } of node.attrs ?? []) {
    if (attribute !== "href" && attribute !== "src" && attribute !== "srcset") continue;
    const candidates = attribute === "srcset" ? parseSrcset(value) : [{ url: value }];
    for (const { url } of candidates) {
      assert.ok(
        /^https?:\/\//iu.test(url) && URL.canParse(url),
        `${name} README requires an absolute URL for ${attribute}: ${url}`,
      );
    }
  }
  for (const child of node.childNodes ?? []) checkLinks(child, name);
}

export function checkPage(file, directory, source, manifest) {
  checkMetadata(source, directory);
  checkMetadata(manifest, directory);
  const readme = execFileSync("tar", ["-xzOf", file, "package/README.md"], { encoding: "utf8" });
  // Render references and raw HTML together, leaving literal code examples alone.
  checkLinks(parseFragment(marked.parse(readme)), source.name);
  execFileSync("node_modules/.bin/publint", [file], { stdio: "inherit" });
  if (source.name === "@clockgrove/client") {
    execFileSync("node_modules/.bin/attw", ["--no-definitely-typed", file], { stdio: "inherit" });
  }
}

export function checkGlobalInstall(scratch, toolchain, generator) {
  const prefix = join(scratch, "global");
  execFileSync(
    "npm",
    [
      "install",
      "--global",
      "--prefix",
      prefix,
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      join(scratch, "cache"),
      toolchain,
      generator,
    ],
    { cwd: scratch, stdio: "inherit" },
  );
  for (const name of ["clockgrove", "create-clockgrove"]) {
    const executable = realpathSync(join(prefix, "bin", name));
    assert.ok(
      executable.startsWith(`${realpathSync(join(prefix, "lib/node_modules", name))}/`),
      `Unexpected owner of ${name}: ${executable}`,
    );
  }
}
