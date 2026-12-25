// pnpm loads this file on every install, `--ignore-scripts` included, and before every script it runs.
// So a fresh clone, a type check and a test run all find the lists made from the source files, with no
// step to remember. It changes nothing of what pnpm installs.
import "./scripts/feature-lists.mjs";
import { writeSourceLists } from "./scripts/source-lists.mjs";

writeSourceLists();
