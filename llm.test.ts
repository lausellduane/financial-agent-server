import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DEFAULT_WORKERS_AI_MODEL } from "./constants.ts";
import {
  WORKERS_AI_MAX_TOKENS,
  WORKERS_AI_TEMPERATURE,
  completeChat,
  llmProvider,
  workersAiOverHttp,
  type ChatTurn,
} from "./llm.ts";

const messages: ChatTurn[] = [{ role: "user", content: "ping" }];

afterEach(() => {
  delete process.env.LLM_PROVIDER;
  delete process.env.WORKERS_AI_MODEL;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.WORKERS_AI_API_TOKEN;
});

test("provider selection follows LLM_PROVIDER and the runtime", () => {
  delete process.env.LLM_PROVIDER;
  assert.equal(llmProvider(), "ollama");

  process.env.LLM_PROVIDER = "workers-ai";
  assert.equal(llmProvider(), "workers-ai");

  process.env.LLM_PROVIDER = "ollama";
  assert.equal(llmProvider(), "ollama");

  process.env.LLM_PROVIDER = "something-else";
  assert.equal(llmProvider(), "ollama");
});

test("completeChat throws when Workers AI returns an empty body", async () => {
  process.env.LLM_PROVIDER = "workers-ai";
  await assert.rejects(
    () =>
      completeChat(messages, {
        workersAi: async () => ({ response: "   " }),
      }),
    /Workers AI returned an empty response/,
  );
});

test("completeChat passes temperature and max_tokens to Workers AI", async () => {
  process.env.LLM_PROVIDER = "workers-ai";
  process.env.WORKERS_AI_MODEL = DEFAULT_WORKERS_AI_MODEL;
  let seen:
    | { model: string; temperature: number; max_tokens: number }
    | undefined;
  const text = await completeChat(messages, {
    workersAi: async (model, input) => {
      seen = {
        model,
        temperature: input.temperature,
        max_tokens: input.max_tokens,
      };
      return { response: "ok" };
    },
  });
  assert.equal(text, "ok");
  assert.deepEqual(seen, {
    model: DEFAULT_WORKERS_AI_MODEL,
    temperature: WORKERS_AI_TEMPERATURE,
    max_tokens: WORKERS_AI_MAX_TOKENS,
  });
});

test("completeChat passes temperature to Ollama", async () => {
  process.env.LLM_PROVIDER = "ollama";
  let temperature: number | undefined;
  const text = await completeChat(messages, {
    ollamaChat: async (args) => {
      temperature = args.options.temperature;
      return { message: { content: "local" } };
    },
  });
  assert.equal(text, "local");
  assert.equal(temperature, WORKERS_AI_TEMPERATURE);
});

const httpInput = {
  messages,
  temperature: WORKERS_AI_TEMPERATURE,
  max_tokens: WORKERS_AI_MAX_TOKENS,
};

function fakeFetch(status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (seen) {
      seen.url = String(url);
      if (init) seen.init = init;
    }
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

test("Workers AI over HTTP posts to the account's model and returns the result", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "acct123";
  process.env.WORKERS_AI_API_TOKEN = "test-token";
  const seen: { url?: string; init?: RequestInit } = {};
  const result = await workersAiOverHttp(
    DEFAULT_WORKERS_AI_MODEL,
    httpInput,
    fakeFetch(200, { success: true, result: { response: "pong" } }, seen),
  );
  assert.deepEqual(result, { response: "pong" });
  assert.equal(
    seen.url,
    `https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/${DEFAULT_WORKERS_AI_MODEL}`,
  );
  assert.equal(seen.init?.method, "POST");
  assert.equal(
    (seen.init?.headers as Record<string, string>).Authorization,
    "Bearer test-token",
  );
  assert.deepEqual(JSON.parse(String(seen.init?.body)), httpInput);
});

test("Workers AI over HTTP refuses to run without its account and token", async () => {
  await assert.rejects(
    () => workersAiOverHttp(DEFAULT_WORKERS_AI_MODEL, httpInput, fakeFetch(200, {})),
    /CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN/,
  );
});

test("Workers AI over HTTP reports a failure without the token", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "acct123";
  process.env.WORKERS_AI_API_TOKEN = "test-token";
  await assert.rejects(
    () =>
      workersAiOverHttp(
        DEFAULT_WORKERS_AI_MODEL,
        httpInput,
        fakeFetch(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] }),
      ),
    (error: Error) => {
      assert.match(error.message, /HTTP 403\): Authentication error/);
      assert.doesNotMatch(error.message, /test-token/);
      return true;
    },
  );
  await assert.rejects(
    () => workersAiOverHttp(DEFAULT_WORKERS_AI_MODEL, httpInput, fakeFetch(502, "<html>bad gateway")),
    /HTTP 502/,
  );
  // A 200 that does not say success is still a failure.
  await assert.rejects(
    () => workersAiOverHttp(DEFAULT_WORKERS_AI_MODEL, httpInput, fakeFetch(200, { result: {} })),
    /HTTP 200/,
  );
});
