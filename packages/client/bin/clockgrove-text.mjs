#!/usr/bin/env node
// The plain-text client. Node runs the TypeScript sources directly through the local hooks.
import "../conformance/typescript-hooks.mjs";

const { main } = await import("../text/main.ts");
process.exitCode = await main(process.argv.slice(2));
