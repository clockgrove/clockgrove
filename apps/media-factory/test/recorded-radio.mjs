import { parentPort } from "node:worker_threads";
import "./preload.mjs";
import "../../../packages/client/conformance/typescript-hooks.mjs";

const { command } = await import("../src/command.ts");
const { radioMixes } = await import("./recordings.mjs");

parentPort.on("message", async (input) => {
  const frame = await command("sound", [Buffer.from(input)]);
  parentPort.postMessage({ frame, mixes: radioMixes.splice(0) });
});
