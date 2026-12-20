// A world sharing its Cloudflare zone with other worlds cannot own zone-level
// WAF or rate-limit rulesets: Cloudflare allows one entry-point ruleset per
// phase per zone. Its own Worker enforces the HTTPS-only rule and counts the
// request budget per host instead, so worlds sharing a zone never count
// against each other's budget. The budget keeps today's Free rule's `/v1/*`
// scope and its per-location, per-IP counting.

/** The Cloudflare Workers Rate Limiting binding; workers-types has no type for it. */
export interface RequestBudget {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export async function sharedZoneRefusal(
  request: Request,
  budget: RequestBudget | undefined,
): Promise<Response | undefined> {
  if (budget === undefined) return undefined;
  const url = new URL(request.url);
  if (url.protocol !== "https:") {
    return Response.json({ error: "https_required" }, { status: 403 });
  }
  if (!url.pathname.startsWith("/v1/")) return undefined;
  const { success } = await budget.limit({
    key: `${url.host} ${request.headers.get("cf-connecting-ip") ?? "unknown"}`,
  });
  if (success) return undefined;
  return Response.json(
    { error: "request_budget_exceeded" },
    { status: 429, headers: { "retry-after": "60" } },
  );
}
