// The MCP Apps a world includes (docs/protocols/mcp/apps.md): the world's `mcpApps` setting, and the
// `mcpApp` block an app's own package.json declares.
import { z } from "zod";

const unique = (list: readonly string[]) => new Set(list).size === list.length;
// An exact origin, so what the owner allows and what the app asks for compare as text, and so no
// path, query or credential can travel in one. A leading `*.` stands for any subdomain.
const origin = z.string().max(300).refine(
  (value) => {
    const host = value.replace("://*.", "://");
    if (!/^(?:https|wss):\/\/[a-z0-9.-]+(?::\d+)?$/.test(host) || !URL.canParse(host)) return false;
    const url = new URL(host);
    return `${url.protocol}//${url.host}` === host;
  },
  { message: "an exact https or wss origin, such as https://api.example.com or https://*.example.com" },
);
const origins = z.array(origin).refine(unique, { message: "each address is named once" }).optional();

/** What an app may reach beyond its own frame, in the extension's own words (`_meta.ui`). */
const access = {
  csp: z
    .strictObject({
      connectDomains: origins,
      resourceDomains: origins,
      frameDomains: origins,
      baseUriDomains: origins,
    })
    .optional(),
  permissions: z
    .strictObject({ camera: z.strictObject({}).optional(), microphone: z.strictObject({}).optional() })
    .optional(),
};

const packageName = z
  .string()
  .max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, { message: "not an npm package name" });

/** A world's `mcpApps`: each package it includes and the access its owner allows; none by default. */
export const mcpAppsSetting = z
  .array(
    z.strictObject({
      package: packageName,
      version: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, {
        message: "not an exact version, such as 1.2.0",
      }),
      allow: z.strictObject(access).optional(),
    }),
  )
  .refine((list) => unique(list.map((app) => app.package)), {
    message: "each app package is named once",
  });

/** The `mcpApp` block of an app's package.json. */
export const mcpAppDeclaration = z.strictObject({
  title: z.string().min(1).max(100),
  description: z.string().min(1).max(500).optional(),
  // Read out of the tarball by name, so it holds nothing `tar` reads as an option or a pattern.
  html: z.string().regex(/^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.html$/, {
    message: "not the path of an .html file in the package",
  }),
  tools: z.array(z.string().regex(/^[a-z0-9_]{1,64}$/)).min(1).refine(unique, {
    message: "each tool is named once",
  }),
  ...access,
});
