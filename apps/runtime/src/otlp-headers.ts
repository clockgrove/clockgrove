/** Parses `OTEL_EXPORTER_OTLP_HEADERS` form; throws on a pair without a name or a bad value. */
export function otlpHeaders(value: string | undefined): Headers {
  const headers = new Headers({ "content-type": "application/json" });
  if (value === undefined || value.trim() === "") return headers;
  try {
    for (const pair of value.split(",")) {
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      if (at === -1 || name === "") throw new Error("Invalid OTLP headers");
      // Headers refuses a name or value that is not a valid field, CR and LF included.
      headers.set(name, decodeURIComponent(pair.slice(at + 1).trim()));
    }
  } catch {
    throw new Error("Invalid OTLP headers");
  }
  return headers;
}
