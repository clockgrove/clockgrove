import { join, resolve } from "node:path";

// The standalone CLI lives in bin/ and ships a precompiled worker beside it.
declare const CLOCKGROVE_STANDALONE: boolean;
export const standalone = typeof CLOCKGROVE_STANDALONE !== "undefined" && CLOCKGROVE_STANDALONE;

export const REPO_ROOT = resolve(import.meta.dirname, standalone ? ".." : "../../..");
export const WORLDS_ROOT = join(REPO_ROOT, "worlds");
