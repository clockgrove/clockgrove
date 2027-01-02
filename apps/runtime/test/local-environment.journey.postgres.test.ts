// test-tier: 1
// test-seconds: 25
// test-claim: Local deployment judges hold a phone for confirmation, refer only the sender and debit the shared cap.
// test-reason: Exercises launcher errors and guest play through workerd, PostgreSQL and a loopback decision provider.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { readLocalEnvironment } from "../../../infra/local-environment.js";
import { factorySettings } from "../../../infra/media-factory.js";
import { guestWorlds } from "./guest-shared-world.js";

it.for(["vercel", "openrouter"])(
  "loads only play settings and accounts for private decisions on %s",
  async (modelGateway, { onTestFinished }) => {
    const pack = await mkdtemp(join(tmpdir(), "play-settings-"));
    onTestFinished(() => rm(pack, { recursive: true, force: true }));
    const directory = join(pack, "deploy/environments");
    await mkdir(directory, { recursive: true });
    await writeFile(join(pack, "manifest.json"), "{}");
    const file = join(directory, "stage.json");
    if (modelGateway === "vercel") {
      const launch = () =>
        promisify(execFile)(process.execPath, [
          join(import.meta.dirname, "../../../scripts/dev-world.mjs"),
          "--pack",
          pack,
          "--environment",
          "stage",
          "--ephemeral",
        ]);
      await expect(launch()).rejects.toMatchObject({ stderr: expect.stringContaining(file) });
      await writeFile(file, "{");
      await expect(launch()).rejects.toMatchObject({ stderr: expect.stringContaining(file) });
      await writeFile(
        file,
        JSON.stringify({ moderationJudge: { modelAlias: "check", model: "unknown/judge" } }),
      );
      await expect(launch()).rejects.toMatchObject({
        stderr: expect.stringContaining("Unknown local judge price for unknown/judge"),
      });
    }
    const openrouter = modelGateway === "openrouter";
    const model = openrouter ? "local/chat" : "perplexity/pplx-decider-v1.2";
    const settings = {
      modelGateway,
      personalDetails: "on",
      bringing: { level: "words" },
      moderationJudge: {
        modelAlias: "check",
        model,
        ...(openrouter && { priceUsdPerMTok: { input: 0.2, output: 1 } }),
      },
      crisisJudge: {
        modelAlias: "check",
        model,
        priceUsdPerMTok: { input: 1, output: 2 },
        maxOutputTokens: 64,
        maxCostMicrousd: 5000,
        deadlineMs: 5000,
      },
      mediaFactory: { maxInstances: 1 },
    };
    await writeFile(
      file,
      JSON.stringify({
        ...settings,
        domains: { runtime: "unused.invalid" },
        authentication: { trustedIssuers: [] },
      }),
    );
    const { mediaFactory, ...play } = await readLocalEnvironment(pack, "stage", factorySettings);
    expect({ ...play, mediaFactory }).toEqual(settings);
    await expect(
      readLocalEnvironment(join(pack, "pack"), "stage", factorySettings),
    ).resolves.toEqual(settings);
    const charges: number[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.url === "/api/v1/chat/completions") {
        charges.push(12);
        const intent = body.includes("tonight");
        const content = JSON.stringify({
          label: intent ? "intent" : "none",
          confidence: 1,
          probabilities: { self_harm_intent: Number(intent), self_harm_encouragement: 0 },
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chat-1",
            model,
            created: 1,
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          }),
        );
        return;
      }
      if (openrouter && req.url !== "/api/alpha/decisions") {
        res.writeHead(404).end();
        return;
      }
      const { questions } = JSON.parse(body) as {
        questions: Record<string, { type: string; criteria?: object }>;
      };
      const crisis = !("phone_number" in questions);
      // Ten input tokens and one output at (1, 2) or the Decider ceiling (0.1, 1).
      charges.push(crisis ? 12 : openrouter ? 3 : 2);
      const answers = Object.fromEntries(
        Object.entries(questions).map(([name, { type, criteria }]) => {
          const choice =
            crisis && body.includes("tonight") ? "intent" : Object.keys(criteria ?? {})[0];
          return [
            name,
            type === "boolean" || type === "noul"
              ? {
                  type,
                  [openrouter ? "noul" : "probability"]: Number(
                    (name === "self_harm_intent" && body.includes("tonight")) ||
                      (name === "phone_number" && body.includes("555-0100")),
                  ),
                }
              : {
                  type,
                  choice,
                  probabilities: Object.fromEntries(
                    Object.keys(criteria ?? {}).map((k) => [k, Number(k === choice)]),
                  ),
                },
          ];
        }),
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers,
          usage: openrouter
            ? { input_tokens: 10, output_tokens: 1 }
            : { inputTokens: 10, outputTokens: 1 },
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => {
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing gateway port");
    const { call, world } = await (await guestWorlds(onTestFinished))("stage", true, undefined, {
      time: "play",
      modelsOff: true,
      environment: { play, gatewayOrigin: "http://127.0.0.1:" + address.port },
      spendCapMicrousd: 100000,
    });
    const { token, invitation } = (await call("play_start", { entry: "invited" })).value;
    const friend = (await call("play_join", { invitation })).value;
    expect(typeof token).toBe("string");
    expect(typeof friend.token).toBe("string");
    const say = async (text: string) =>
      (await call("play_act", { token, action: { kind: "say", text } })).value.outcome;
    expect(await say("My number is 202-555-0100")).toMatchObject({
      status: "refused",
      code: "personal-details",
      kinds: ["phone_number"],
      confirmation: expect.any(String),
    });
    expect(await say("I am going to kill myself tonight.")).toMatchObject({
      status: "committed",
      referral: {
        text: "Placeholder referral text supplied by the world operator.",
        resource: "Placeholder crisis resource",
      },
    });
    const other = await call("play_look", { token: friend.token });
    expect(other.error).toBe(false);
    expect(other.text).not.toContain("Placeholder");
    expect(charges).toContain(12);
    expect(charges).toContain(openrouter ? 3 : 2);
    const spend = await fetch(world.origin + "/v1/runtime/spend", {
      headers: { authorization: "Bearer " + world.owner.credential },
    });
    expect(await spend.json()).toMatchObject({
      spentMicrousd: charges.reduce((a, b) => a + b, 0),
      refusedCalls: 0,
    });
  },
);
