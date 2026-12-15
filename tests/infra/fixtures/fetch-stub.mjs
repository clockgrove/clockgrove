// Loaded with `--import` by tests/infra/cli-output.journey.test.mjs: stands in for the network so a
// provider's failure or response carries a planted value. The behaviour is data in
// CLI_FETCH_STUB, never code: {"refuse": reason} throws as a failed request does, and
// {"json": body} answers with that body.
const stub = JSON.parse(process.env.CLI_FETCH_STUB ?? "{}");
globalThis.fetch = async (url) => {
  if (typeof stub.refuse === "string")
    throw new TypeError(
      `request to ${decodeURIComponent(String(url))} failed, reason: ${stub.refuse}`,
    );
  return Response.json(stub.json ?? {});
};
