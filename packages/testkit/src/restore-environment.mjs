// A Vitest setup file (issue 723): in a project with `isolate: false` the test files of one test
// process share `process.env`, so a file that assigns a variable when it is collected would hand it
// to every later file. This restores the environment the file started with once the file ends.
import { afterAll } from "vitest";

const before = { ...process.env };

afterAll(() => {
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
});
