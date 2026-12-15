import { now } from "./clock.js";
import { exportConsumerSpan, type OtlpTelemetryEnvironment } from "./otlp-telemetry-sink.js";

// A fixed object outside every versioned space route cannot displace a world's alarm.
export const SERVICE_PROBE = "qualification-wave3-services";
export const RETRY_SECONDS = 1;

export function serviceVersion(env: {
  PROVIDER_ENVIRONMENT?: string | undefined;
  RUNTIME_ORIGIN?: string | undefined;
  QUALIFICATION_VERSION?: { readonly id: string } | undefined;
}) {
  if (env.PROVIDER_ENVIRONMENT === "local") return "hosted only";
  if (
    env.PROVIDER_ENVIRONMENT === "staging" &&
    env.RUNTIME_ORIGIN === "https://staging.clockgrove.dev"
  )
    return env.QUALIFICATION_VERSION?.id;
  return undefined;
}

type ProbeMessage = { probe: typeof SERVICE_PROBE; version: string; traceparent: string };

export function isServiceMessage(body: unknown): body is ProbeMessage {
  return (
    typeof body === "object" &&
    body !== null &&
    "probe" in body &&
    body.probe === SERVICE_PROBE &&
    "version" in body &&
    typeof body.version === "string" &&
    "traceparent" in body &&
    typeof body.traceparent === "string" &&
    /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/u.test(body.traceparent)
  );
}

export type ProbeAction =
  | { kind: "start" | "status" | "sent" }
  | { kind: "delivery"; id: string; attempt: number };

export type ProbeRecord = {
  message: ProbeMessage;
  due: number;
  alarm?: boolean;
  first?: { id: string; at: number };
  redelivery?: boolean;
  sent?: boolean;
};

type ProbeTarget = {
  qualificationService?(message: ProbeMessage, action: ProbeAction): Promise<boolean>;
};

const hex = () => crypto.randomUUID().replaceAll("-", "");

export async function runServiceProbe(
  target: ProbeTarget,
  version: string,
  queue: { send(body: unknown): Promise<void> },
) {
  const message: ProbeMessage = {
    probe: SERVICE_PROBE,
    version,
    traceparent: `00-${hex()}-${hex().slice(0, 16)}-01`,
  };
  if (!(await target.qualificationService?.(message, { kind: "start" })))
    throw new Error("Missing service probe");
  await queue.send(message);
  // Sample twice per retry interval. Leave ten seconds of stagingRuntime's 30 s for other I/O.
  const deadline = now() + 20_000;
  while (now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    if (await target.qualificationService?.(message, { kind: "status" }))
      return {
        alarm: "delivered",
        queue: { attempts: 2, delayed: true, dlq: "sent" },
        trace: "exported",
      };
  }
  throw new Error("Service probe incomplete");
}

export async function deliverServiceProbe(
  target: ProbeTarget,
  message: ProbeMessage,
  id: string,
  attempt: number,
  dlq: { send(body: unknown): Promise<void> } | undefined,
  environment: OtlpTelemetryEnvironment,
) {
  const start = now();
  if (!(await target.qualificationService?.(message, { kind: "delivery", id, attempt })))
    return "stale";
  if (attempt === 1) return "retry";
  const [, traceId, parentSpanId] = message.traceparent.split("-");
  if (!traceId || !parentSpanId || !dlq) throw new Error("Service export failed");
  await exportConsumerSpan(environment, SERVICE_PROBE, traceId, parentSpanId, start);
  await dlq.send(message);
  await target.qualificationService?.(message, { kind: "sent" });
  return "sent";
}
