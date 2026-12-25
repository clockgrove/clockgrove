import type { Route, RouteGroup, RouteGroups } from "./group.js";
import * as listed from "./groups.js";

// Fails to compile while a group's file is missing from the list in `groups.ts`.
const complete: { readonly [Id in keyof RouteGroups as `${Id}Routes`]: RouteGroup<Id> } = listed;

const table = new Map<string, Route>();
for (const { routes } of Object.values<RouteGroup>(complete))
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    // One owner for each path, so the order of the list never decides an answer.
    if (table.has(key)) throw new Error(`two routes answer ${key}`);
    table.set(key, route);
  }

/** Every route the server answers. */
export const routes: readonly Route[] = [...table.values()];

/** The route that answers a request: its method and its whole path, exactly. */
export const routeFor = (method: string, path: string): Route | undefined =>
  table.get(`${method} ${path}`);
