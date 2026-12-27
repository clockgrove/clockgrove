import type { Plugin } from "vitest/config";
export function testTimingPlugins(): Pick<Plugin, "name" | "configureVitest">[];
