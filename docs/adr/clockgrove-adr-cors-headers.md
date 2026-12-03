# ADR: CORS Headers Written by the Runtime

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 03, 2026  
**Accepted baseline:** `clockgrove-prd-v0.5.md` v0.5.10, [clockgrove-cloudflare-implementation-plan.md](../clockgrove-cloudflare-implementation-plan.md) v3.12, and implementation Waves 0–12 (the runtime's `CLIENT_ORIGINS` setting, `apps/runtime/src/cors.ts`)  
**Scope:** Cross-origin browser clients of the world runtime (issue 669)

---

## Decision

The runtime writes its CORS headers itself, in `apps/runtime/src/cors.ts`, about forty lines, rather than through a library. It answers a preflight from an origin the deployment names in `CLIENT_ORIGINS` with the allowed methods (`GET, POST, OPTIONS`), request headers (`authorization, content-type, x-correlation-id`, and the MCP transport's `mcp-protocol-version, mcp-session-id, last-event-id`) and a 600 s `Access-Control-Max-Age`. It adds `Access-Control-Allow-Origin`, `Access-Control-Expose-Headers` and `Vary: Origin` to that origin's answers. It never sends `Access-Control-Allow-Credentials`, because every route a configured origin may call authenticates by bearer tokens and reads no cookie. A request with no Origin (a native client) or from another origin is still answered on its token, only without CORS headers, since an Origin grants nothing when no ambient credential exists.

## What we looked at

- **`cors` (Express middleware):** works on Node's `req`/`res` objects, not on a Workers `Request` and `Response`.
- **`hono/cors`:** fits `fetch` handlers but is a middleware of the Hono router; using it means adopting Hono's context around a runtime that has its own router (`RuntimeWorker`), for a few header lines.
- **`itty-router`'s `cors`:** the same trade, tied to its router.

None fits a plain `fetch` handler without bringing a framework, so the exception applies: no library fits without an unwanted framework dependency. The headers follow the Fetch standard's CORS protocol; revisit this if the runtime adopts a router that ships CORS.
