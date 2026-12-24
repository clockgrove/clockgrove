/**
 * One of the desk's routes under its address, whose own path is kept: a deployed desk answers at a
 * path of its world's host, `https://<host>/media-desk`.
 */
export function mediaDeskRoute(deskUrl: string, route: `/${string}`): URL {
  const url = new URL(deskUrl);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}${route}`;
  url.search = "";
  url.hash = "";
  return url;
}
