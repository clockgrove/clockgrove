import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { marked } from "marked";
import parseSrcset from "parse-srcset";
import { parseFragment } from "parse5";

const repository = "https://github.com/clockgrove/clockgrove";

export function checkPage(file, manifest, directory) {
  const { name, description, keywords } = manifest;
  assert.match(description, /^\S[^.!?\r\n]*\.$/u, `${name}: describe the package in one sentence`);
  assert.ok(description.length <= 120, `${name}: description exceeds 120 characters`);
  assert.ok(
    Array.isArray(keywords) &&
      keywords.length >= 5 &&
      keywords.length <= 10 &&
      keywords.every((word) => typeof word === "string" && word.trim()) &&
      new Set(keywords).size === keywords.length,
    `${name}: supply 5–10 distinct keywords`,
  );
  assert.equal(manifest.repository.type, "git");
  assert.equal(manifest.repository.directory, directory);
  assert.equal(manifest.homepage, `${repository}/tree/main/${directory}#readme`);
  assert.equal(manifest.bugs?.url, `${repository}/issues`);
  assert.equal(manifest.license, "MIT");
  assert.match(manifest.author, /\bClockgrove\b/u);
  assert.equal(manifest.engines?.node, ">=24.21.0");

  const readme = execFileSync("tar", ["-xzOf", file, "package/README.md"], { encoding: "utf8" });
  // Render first so reference links and inline HTML share one check and code examples stay inert.
  checkLinks(parseFragment(marked.parse(readme)), name);
  execFileSync("node_modules/.bin/publint", [file], { stdio: "inherit" });
}

function checkUrl(value, name) {
  const url = URL.parse(value);
  assert.ok(
    url && ["https:", "http:"].includes(url.protocol),
    `${name}: expected an absolute README URL, got "${value}"`,
  );
}

function checkLinks(node, name) {
  for (const attribute of node.attrs ?? []) {
    if (attribute.name === "href" || attribute.name === "src") {
      checkUrl(attribute.value, name);
    } else if (
      attribute.name === "srcset" &&
      (node.tagName === "source" || node.tagName === "img")
    ) {
      for (const candidate of parseSrcset(attribute.value)) checkUrl(candidate.url, name);
    }
  }
  for (const child of node.childNodes ?? []) checkLinks(child, name);
}
