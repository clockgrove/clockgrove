import { type LivingAction, record, string } from "@clockgrove/contracts/client";

interface Issue {
  keyword: string;
  instancePath: string;
  schemaPath: string;
  message?: string;
  params: { missingProperty?: string; additionalProperty?: string };
}

interface Validator<T> {
  (value: unknown): value is T;
  errors?: Issue[] | null;
}

interface Compiler {
  compile<T>(schema: Record<string, unknown>): Validator<T>;
}

interface ToolList {
  listTools(): Promise<{
    tools: { name: string; inputSchema: { properties?: Record<string, unknown> | undefined } }[];
  }>;
}

function problem(errors: Issue[]) {
  // Ajv also reports missing fields from unrelated alternatives of nested choices.
  const mismatches = errors
    .filter((issue) => issue.schemaPath.endsWith("/properties/kind/const"))
    .map((issue) => issue.schemaPath.slice(0, -"/properties/kind/const".length));
  const relevant = errors.filter(
    (item) =>
      item.keyword !== "oneOf" &&
      !mismatches.some((path) => item.schemaPath.startsWith(`${path}/`)),
  );
  // Prefer a bad supplied value over missing keys from another valid shape.
  const issue =
    relevant.find(
      (item) => item.keyword !== "required" && item.keyword !== "additionalProperties",
    ) ??
    relevant[0] ??
    errors.find((item) => item.instancePath.endsWith("/kind")) ??
    errors[0];
  const key = issue?.params.missingProperty ?? issue?.params.additionalProperty;
  const suffix = key === undefined ? "" : `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
  return {
    ok: false as const,
    field: (issue?.instancePath ?? "") + suffix,
    reason: issue?.message ?? "Invalid action",
  };
}

/**
 * Check a JSON action against a trusted world's advertised play_act choices.
 * Supply a non-mutating Ajv instance with allErrors enabled. Fields are JSON Pointers.
 * Only the world can decide whether a particular player may act now.
 */
export async function livingActionChecker(connection: ToolList, compiler: Compiler) {
  const { tools } = await connection.listTools();
  const action = tools.find((tool) => tool.name === "play_act")?.inputSchema.properties?.action;
  const { oneOf } = record(action, "play_act.action");
  if (!Array.isArray(oneOf) || !oneOf.length) throw new TypeError("Missing play_act alternatives");
  const choices = new Map<string, unknown[]>();
  for (const variant of oneOf) {
    const fields = record(record(variant, "action").properties, "action.properties");
    const kind = string(record(fields.kind, "kind").const, "kind.const");
    const group = choices.get(kind) ?? [];
    group.push(variant);
    choices.set(kind, group);
  }
  const validators = new Map<string, Validator<LivingAction>>();
  return (candidate: unknown) => {
    const kind =
      candidate && typeof candidate === "object" && "kind" in candidate
        ? candidate.kind
        : undefined;
    if (typeof kind !== "string" || !choices.has(kind)) {
      return { ok: false as const, field: "/kind", reason: "Unknown or missing action kind" };
    }
    let validate = validators.get(kind);
    if (!validate) {
      validate = compiler.compile<LivingAction>({ oneOf: choices.get(kind) });
      validators.set(kind, validate);
    }
    return validate(candidate)
      ? { ok: true as const, value: candidate }
      : problem(validate.errors ?? []);
  };
}
