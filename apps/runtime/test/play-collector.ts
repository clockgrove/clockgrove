import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function playCollector(finish?: Promise<void>) {
  const metricBodies: string[] = [];
  const calls: { labels: Record<string, string>; count: string; body: string }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    if (request.url === "/v1/metrics") {
      metricBodies.push(body);
      const metrics = JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics;
      for (const metric of metrics) {
        if (metric.name !== "clockgrove.play.calls") continue;
        for (const point of metric.sum.dataPoints) {
          const labels: Record<string, string> = {};
          for (const { key, value } of point.attributes) labels[key] = value.stringValue;
          calls.push({ labels, count: point.asInt, body });
        }
      }
    }
    await finish;
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    calls,
    metricBodies,
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
