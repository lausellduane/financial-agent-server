// Runs the API specs against the Node server.
//
// These specs were written for the Cloudflare Worker, where each test spoke to
// a fetch handler, a Durable Object per identity and an AI binding. This file
// gives them the same three handles (`exports.default.fetch`, `env.LEDGER`,
// `env.AI`) backed by the Express app, its one SQLite ledger and the Workers AI
// seam in llm.ts, so the specs keep checking the same behavior.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { setWorkersAiForTests } from "../llm.ts";
import { app, nodeLedgerForTests, resetMemoryLedgerForTests } from "../server.ts";

// The specs replace globalThis.fetch to serve Access keys. Requests to the
// server under test must not go through that replacement.
const realFetch = globalThis.fetch.bind(globalThis);

let server: http.Server | null = null;
let base = "";

type SqlValue = string | number | null;

// The server keeps one ledger, so every name leads to it. Each test starts
// with it empty (see installHarness), which is what separate objects gave.
function ledgerStub() {
  return new Proxy(
    {},
    {
      get: (_target, method: string) =>
        async (...args: unknown[]) => {
          const { store } = await nodeLedgerForTests();
          const fn = (store as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
          if (typeof fn !== "function") throw new Error(`no ledger method ${method}`);
          return fn.apply(store, args);
        },
    },
  ) as Record<string, (...args: any[]) => Promise<any>>;
}

export const env = {
  LEDGER: {
    idFromName: (name: string) => name,
    get: (_id: string) => ledgerStub(),
  },
  AI: {
    // Specs replace this with vi.spyOn. Unreplaced, a model call fails as a
    // missing binding would.
    run: async (_model: string, _input: unknown): Promise<unknown> => {
      throw new Error("AI.run was called without a test double");
    },
  },
};

export const exports = {
  default: {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const method = request.method;
      const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
      return realFetch(`${base}${url.pathname}${url.search}`, {
        method,
        headers: request.headers,
        ...(body ? { body } : {}),
        redirect: "manual",
      });
    },
  },
};

// Gives a spec the raw SQL the Durable Object exposed, to build an old schema.
export async function runInDurableObject<T>(
  _stub: unknown,
  fn: (
    instance: null,
    state: {
      storage: {
        sql: { exec<R = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): { toArray(): R[] } };
      };
    },
  ) => T | Promise<T>,
): Promise<T> {
  const { sql } = await nodeLedgerForTests();
  return fn(null, {
    storage: {
      sql: {
        exec: <R>(query: string, ...bindings: SqlValue[]) => {
          const rows = sql.all<R>(query, ...bindings);
          return { toArray: () => rows };
        },
      },
    },
  });
}

// Call once at the top of a spec file.
export function installHarness(): void {
  beforeAll(async () => {
    // A hosted server: Access is required and configured, and the model is
    // Workers AI, reached through env.AI.run.
    process.env.ACCESS_REQUIRED = "1";
    process.env.ACCESS_TEAM_DOMAIN = "testteam";
    process.env.ACCESS_AUD = "test-aud";
    process.env.LLM_PROVIDER = "workers-ai";
    delete process.env.LEDGER_DB;
    setWorkersAiForTests((model, input) => env.AI.run(model, input));
    server = http.createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    resetMemoryLedgerForTests();
  });

  afterAll(async () => {
    setWorkersAiForTests(null);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  });
}
