import { execFileSync } from "node:child_process";

// Git's repository-local environment must never redirect an operation into the caller's repo.
const localVariables = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);
export function gitEnvironment(environment = process.env) {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) =>
        key !== "GH_TOKEN" &&
        key !== "GITHUB_TOKEN" &&
        !localVariables.has(key) &&
        !/^GIT_CONFIG_(KEY|VALUE)_/u.test(key) &&
        !/^GIT_TRACE/u.test(key) &&
        key !== "GIT_CURL_VERBOSE",
    ),
  );
}
/**
 * @param {string} directory
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, input?: string | Buffer, encoding?: BufferEncoding | null }} [options]
 */
export function git(directory, args, { env = gitEnvironment(), input, encoding = "utf8" } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: directory,
      env,
      input,
      encoding,
      stdio: "pipe",
    });
  } catch {
    // Git errors can contain authentication headers or caller-controlled URLs.
    throw new Error(
      `Git ${args[0]} failed; inspect the repository locally before publishing again.`,
    );
  }
}
