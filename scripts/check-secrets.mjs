import { AssertionError } from "node:assert";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let compiler;

// No path exemptions: fixtures construct synthetic values at runtime.
const patterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----(?:(?:\\r)?\\n|\r?\n)(?:(?:Proc-Type|DEK-Info):[^\\\r\n]+(?:(?:\\r)?\\n|\r?\n))*(?:(?:\\r)?\\n|\r?\n)*[A-Za-z0-9+/=]{16,}/u,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u,
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/u,
  /\b(?:sk-(?:proj-)?|sk_live_|rk_live_|xox[baprs]-)[A-Za-z0-9_-]{16,}\b/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
  /(?:postgres(?:ql)?|mysql|redis):\/\/[^\s/:]+:[^\s/@]+@/iu,
  /\bBearer\s+[A-Za-z0-9._-]{20,}/iu,
  /["']?(?:[A-Z_]*(?:API_KEY|API_TOKEN|CLIENT_SECRET|SECRET_KEY|PRIVATE_KEY|PASSWORD|AUTH_SECRET|DATABASE_URL|OTLP_TOKEN)|api[_-]?key|api[_-]?token|client[_-]?secret|password|secret)["']?\s*[:=]\s*["'][^"'\r\n]{4,}["']/u,
  /^[\t ]*(?:export[\t ]+)?(?:[A-Z_]*(?:API_KEY|API_TOKEN|CLIENT_SECRET|SECRET_KEY|PRIVATE_KEY|PASSWORD|AUTH_SECRET|DATABASE_URL|OTLP_TOKEN)|api[_-]?key|api[_-]?token|client[_-]?secret|password|secret)[\t ]*=[\t ]*(?!\$|var\.|local\.|neon_role\.|process\.)[^\s"'#;]{1,}/mu,
];

function dependencyObservation(source, location, match, rule) {
  if (rule !== 7 || !/(?:^|\/)package\.json(?:\s|$)/u.test(location)) return false;
  try {
    JSON.parse(source);
  } catch {
    return false;
  }
  const tokens = [...source.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,]+/gu)];
  const dependencyGroups = new Set([
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]);
  let cursor = 0;
  let observed = false;
  let duplicate = false;
  function value(parents) {
    const token = tokens[cursor++];
    if (token[0] === "{") {
      const keys = new Set();
      while (tokens[cursor][0] !== "}") {
        const keyToken = tokens[cursor++];
        const key = JSON.parse(keyToken[0]);
        if (keys.has(key)) duplicate = true;
        keys.add(key);
        cursor++; // colon
        const scalar = tokens[cursor];
        if (
          parents.length === 1 &&
          dependencyGroups.has(parents[0]) &&
          /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/u.test(key) &&
          scalar[0].startsWith('"') &&
          /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(JSON.parse(scalar[0])) &&
          match.index >= keyToken.index &&
          match.index < keyToken.index + keyToken[0].length &&
          match.index + match[0].length === scalar.index + scalar[0].length
        )
          observed = true;
        value([...parents, key]);
        if (tokens[cursor][0] === ",") cursor++;
      }
      cursor++;
    } else if (token[0] === "[") {
      while (tokens[cursor][0] !== "]") {
        value([...parents, null]);
        if (tokens[cursor][0] === ",") cursor++;
      }
      cursor++;
    }
  }
  // Root dependency properties are metadata, not credential assignments. Match
  // exact property spans so identical text in another JSON context still refuses.
  value([]);
  return observed && !duplicate;
}

function syntaxObservation(source, location, match, rule) {
  if (!/\.[cm]?[jt]sx?(?:\s|$)/u.test(location)) return false;
  // The install recorder imports this module before dependencies exist.
  // Parsing is needed only when a JavaScript assignment match needs classification.
  try {
    compiler ??= require("typescript");
  } catch {
    return false;
  }
  const ts = compiler;
  // Parent links only for rule 7, whose catalog check reads a node's parent. Building them for a
  // whole bundled Worker to classify one rule 8 assignment took about 40% of its parse.
  const file = ts.createSourceFile(location, source, ts.ScriptTarget.Latest, rule === 7);
  if (file.parseDiagnostics.length) return false;
  const start = match.index + match[0].search(/\S/u);
  let containing = file;
  const visit = (node) => {
    if (node.getStart(file) <= start && node.end >= match.index + match[0].length) {
      containing = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(file);
  const reference = (node) =>
    ts.isIdentifier(node) ||
    (ts.isPropertyAccessExpression(node) && reference(node.expression)) ||
    (ts.isElementAccessExpression(node) &&
      reference(node.expression) &&
      (ts.isIdentifier(node.argumentExpression) || ts.isNumericLiteral(node.argumentExpression)));
  const referenceOrAbsent = (node) =>
    reference(node) ||
    (ts.isVoidExpression(node) &&
      ts.isNumericLiteral(node.expression) &&
      node.expression.text === "0");
  // A comparison of two references binds nothing (`secret === record.secret`, a line the MCP
  // SDK's events extension starts with). One side a literal or other expression still refuses.
  if (
    rule === 8 &&
    ts.isBinaryExpression(containing) &&
    [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(
      containing.operatorToken.kind,
    ) &&
    reference(containing.left) &&
    reference(containing.right)
  )
    return true;
  // The first "=" in a strict comparison also matches the assignment pattern.
  if (
    rule === 8 &&
    ts.isBinaryExpression(containing) &&
    containing.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    start >= containing.left.getStart(file) &&
    start < containing.left.end &&
    match.index + match[0].indexOf("=") === containing.operatorToken.getStart(file) &&
    reference(containing.left) &&
    reference(containing.right)
  )
    return true;
  // Classify the whole assignment, never just a matching reference prefix.
  if (
    rule === 8 &&
    ts.isBinaryExpression(containing) &&
    containing.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    const right = containing.right;
    if (referenceOrAbsent(right)) return true;
    // A value derived from references by a method call (`secret = secret.substring(prefix.length)`
    // in the Standard Webhooks library) carries no material of its own. Any literal argument (a
    // string, or a number such as `String.fromCharCode(115, 107)` spells), or one that is not a
    // reference, still refuses.
    if (
      ts.isCallExpression(right) &&
      ts.isPropertyAccessExpression(right.expression) &&
      reference(right.expression) &&
      right.arguments.every((argument) => reference(argument))
    )
      return true;
    // The complete public development sentinel is not private material. This
    // recognizes only its reference fallback form, never a scalar binding.
    return (
      ts.isBinaryExpression(right) &&
      right.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
      reference(right.left) &&
      ts.isStringLiteralLike(right.right) &&
      right.right.text === "runtime-signing-secret-12345678901234567890"
    );
  }
  if (rule === 7 && ts.isPropertyAssignment(containing)) {
    const value = containing.initializer;
    const name = containing.name.getText(file).replace(/^['"]|['"]$/gu, "");
    if (
      ts.isConditionalExpression(value) &&
      ts.isBinaryExpression(value.condition) &&
      value.condition.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      ts.isStringLiteralLike(value.condition.left) &&
      value.condition.left.text === name &&
      referenceOrAbsent(value.whenTrue) &&
      referenceOrAbsent(value.whenFalse)
    ) {
      return true;
    }
    // Diagnostic catalogs use code identifiers and descriptions of those codes,
    // rather than scalar credential bindings. Random literal values still refuse.
    const catalog =
      ts.isStringLiteralLike(value) &&
      ts.isObjectLiteralExpression(containing.parent) &&
      containing.parent.properties.every(
        (entry) =>
          ts.isPropertyAssignment(entry) &&
          /^[A-Z][A-Z_]+$/u.test(entry.name.getText(file)) &&
          ts.isStringLiteralLike(entry.initializer),
      );
    if (catalog && /(?:^INVALID_|_ALREADY_)/u.test(name) && /_PASSWORD$/u.test(name)) {
      const description =
        name === "USER_ALREADY_HAS_PASSWORD"
          ? "User already has a password. Provide that to delete the account."
          : name[0] + name.slice(1).toLowerCase().replaceAll("_", " ");
      return value.text === description;
    }
    // An error code for a key or token (INVALID_API_KEY, FAILED_TO_UPDATE_API_KEY) whose message is
    // an English sentence: a capital, then at least three words of letters only, no digits or
    // symbols a token carries. A token-shaped value under the same code still refuses.
    if (
      catalog &&
      /^(?:INVALID|FAILED_TO|MISSING|EXPIRED)_/u.test(name) &&
      /(?:API_KEY|API_TOKEN)$/u.test(name) &&
      /^[A-Z][a-z]*(?: [A-Za-z]+){2,}\.?$/u.test(value.text)
    ) {
      return true;
    }
  }
  // A documentation example spelling the field's own public placeholder is not a
  // runtime binding. Other comment values and all high-signal material still scan.
  if (rule === 7 && /^password\s*:\s*['"]password['"]$/u.test(match[0])) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, undefined, source);
    while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
      if (
        scanner.getToken() === ts.SyntaxKind.MultiLineCommentTrivia &&
        scanner.getTokenPos() <= match.index &&
        scanner.getTextPos() >= match.index + match[0].length &&
        /^\/\*\*/u.test(scanner.getTokenText()) &&
        /@example\b|```(?:js|ts|javascript|typescript)\b/u.test(scanner.getTokenText())
      )
        return true;
    }
  }
  return false;
}

/**
 * Whether `text` holds a span of the high-signal secret patterns, the matcher `maskSecretValues`
 * masks and `assertNoSecretValues` refuses. Callers that may print a value use it to withhold it.
 */
export function hasSecretShape(text) {
  return typeof text === "string" && patterns.slice(0, 7).some((pattern) => pattern.test(text));
}

/**
 * A name a message may print: shaped as a resource name (lowercase words joined by hyphens, at most
 * 63 characters) and free of every secret shape `hasSecretShape` detects. Anything else, a
 * credential pasted into a name field say, is withheld.
 */
export function shownName(name) {
  return typeof name === "string" &&
    /^(?=.{1,63}$)[a-z0-9]+(?:--?[a-z0-9]+)+$/u.test(name) &&
    !hasSecretShape(name)
    ? name
    : "a value that is not a resource name (withheld)";
}

/** Any other value a message may print: shown only when no secret shape is found in it. */
export const shownValue = (value) => (hasSecretShape(String(value)) ? "(withheld)" : String(value));

/** Secret-holding environment variable names; their values are the job's own secrets. */
const secretNames = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|DATABASE_URL/iu;

/**
 * `text` with each secret value replaced by `***` (GitHub's mask): the values of `env`'s
 * secret-named variables, and every span of the high-signal patterns (private keys, cloud and
 * GitHub tokens, JWTs, credentialed URLs, long bearer tokens). Decision: values under 8 characters
 * are not masked; they are flags or ports, and masking them would hide ordinary output.
 */
export function maskSecretValues(text, env = {}) {
  const values = Object.entries(env)
    .filter(([name, value]) => secretNames.test(name) && typeof value === "string")
    .map(([, value]) => value)
    .filter((value) => value.length >= 8)
    .sort((left, right) => right.length - left.length);
  let masked = text;
  for (const value of values) masked = masked.replaceAll(value, "***");
  for (const pattern of patterns.slice(0, 7))
    masked = masked.replace(new RegExp(pattern.source, `${pattern.flags}g`), "***");
  return masked;
}

/**
 * The one exit point of an infra CLI's output (owner decision on #402): every line it prints and
 * every step-summary write goes through it, masked whole by `maskSecretValues` with the shell's
 * secret values, so a value a message builder missed is still never shown. Per-site `shownName`
 * and `shownValue` stay; they keep the rest of a message readable.
 */
export function maskedOutput(env = process.env) {
  const mask = (text) => maskSecretValues(String(text), env);
  return {
    log: (text) => console.log(mask(text)),
    error: (text) => console.error(mask(text)),
    summary: async (text) => {
      if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, mask(text));
    },
    // One line on stderr and exit code 1. An AssertionError shows its message's first line, never
    // the values it compared; another error its message, or what `other` makes of it. Masked
    // before it is cut, so a multi-line secret is matched whole.
    fail(cli, error, other = (message) => message) {
      const message = mask(error?.message ?? error);
      console.error(
        mask(
          `${cli}: ${error instanceof AssertionError ? message.split("\n")[0] : other(message)}`,
        ),
      );
      process.exitCode = 1;
    },
  };
}

export function assertNoSecretValues(source, location = "configuration") {
  const fail = () => {
    // Never include the matching value in diagnostics.
    throw new Error(`${location}: secret-shaped value detected`);
  };
  // High-signal material is checked in every original byte, including source maps.
  if (hasSecretShape(source)) fail();
  if (/\.map(?:\s|$)/u.test(location)) {
    let map;
    try {
      map = JSON.parse(source);
    } catch {
      /* Scan malformed maps as ordinary text. */
    }
    if (
      map?.version === 3 &&
      Array.isArray(map.sources) &&
      Array.isArray(map.sourcesContent) &&
      map.sources.length === map.sourcesContent.length
    ) {
      for (let index = 0; index < map.sourcesContent.length; index++) {
        const content = map.sourcesContent[index];
        if (content !== null) {
          if (typeof content !== "string" || typeof map.sources[index] !== "string") fail();
          assertNoSecretValues(content, map.sources[index]);
        }
      }
      const { sourcesContent, ...metadata } = map;
      assertNoSecretValues(JSON.stringify(metadata), `${location} metadata`);
      return;
    }
  }
  for (let rule = 7; rule < patterns.length; rule++) {
    // JavaScript references are classified as whole expressions below. Prefix
    // exclusions would hide a reference concatenated with credential material.
    // Keep the original reference grammar for Terraform and other text formats.
    const sourcePattern =
      rule === 8 && /\.[cm]?[jt]sx?(?:\s|$)/u.test(location)
        ? patterns[rule].source.replace("(?!\\$|var\\.|local\\.|neon_role\\.|process\\.)", "")
        : patterns[rule].source;
    const pattern = new RegExp(sourcePattern, `${patterns[rule].flags}g`);
    for (const match of source.matchAll(pattern)) {
      if (
        !dependencyObservation(source, location, match, rule) &&
        !syntaxObservation(source, location, match, rule)
      )
        fail();
    }
  }
}

// One `git cat-file --batch` reads every blob, in the order listed; a process per file took most
// of `pnpm check`'s time (issue 725). Each listing line is "<metadata> TAB <path>", NUL-terminated.
function readBlobs(root, listing, oidOf) {
  const entries = listing
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      return { oid: oidOf(line.slice(0, tab).split(" ")), name: line.slice(tab + 1) };
    })
    .filter(({ oid }) => oid);
  if (!entries.length) return [];
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: `${entries.map(({ oid }) => oid).join("\n")}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  });
  let offset = 0;
  return entries.map(({ oid, name }) => {
    const header = output.indexOf(10, offset);
    const [found, type, size] = output.subarray(offset, header).toString().split(" ");
    if (found !== oid || type !== "blob") throw new Error(`${name}: unreadable git blob`);
    const start = header + 1;
    offset = start + Number(size) + 1;
    return { name, bytes: output.subarray(start, start + Number(size)) };
  });
}

export function checkGitTreeSecrets(root, tree) {
  const listing = execFileSync("git", ["ls-tree", "-r", "-z", tree], {
    cwd: root,
    maxBuffer: 128 * 1024 * 1024,
  });
  // "<mode> blob <oid>"; submodule commits hold no content.
  for (const { name, bytes } of readBlobs(root, listing, ([, type, oid]) =>
    type === "blob" ? oid : undefined,
  ))
    assertNoSecretValues(bytes.toString("utf8"), `${name} (committed tree)`);
}

export async function checkRepositorySecrets(root) {
  // Include HEAD even when a tracked secret has been staged for deletion/replacement.
  const head = (() => {
    try {
      return execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: root,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim();
    } catch {
      return undefined;
    }
  })();
  if (head) checkGitTreeSecrets(root, head);
  const index = execFileSync("git", ["ls-files", "--stage", "-z"], {
    cwd: root,
    maxBuffer: 128 * 1024 * 1024,
  });
  const working = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      cwd: root,
    },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  // "<mode> <oid> <stage>"; a gitlink (mode 160000) holds no content.
  for (const { name, bytes } of readBlobs(root, index, ([mode, oid]) =>
    mode === "160000" ? undefined : oid,
  ))
    assertNoSecretValues(bytes.toString("utf8"), `${name} (index)`);
  for (const name of new Set(working)) {
    try {
      // Only regular files hold content. A sandbox can stand /dev/null in for a protected path it
      // write-protects (Claude Code's own settings files), which cannot be opened there.
      if (!(await stat(path.join(root, name))).isFile()) continue;
      assertNoSecretValues((await readFile(path.join(root, name))).toString("utf8"), name);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await checkRepositorySecrets(
    path.resolve(
      process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    ),
  );
  console.log("repository secret-value check passed");
}
