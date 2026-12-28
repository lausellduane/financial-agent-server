import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import type { NextFunction, Request, Response } from "express";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { accessMiddleware, accessRequired } from "./access.ts";

// The Node server checks the same Access token the Worker does, once Access
// is configured. These run the middleware directly, with Cloudflare's key
// endpoint replaced by a local key.
const TEAM = "node-test-team";
const AUD = "node-test-aud";
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;

let sign: (claims: Record<string, unknown>, audience?: string) => Promise<string>;
const realFetch = globalThis.fetch;

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/cdn-cgi/access/certs`) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  sign = (claims, audience = AUD) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
});

afterEach(() => {
  delete process.env.ACCESS_REQUIRED;
  delete process.env.ACCESS_TEAM_DOMAIN;
  delete process.env.ACCESS_AUD;
});

test.after(() => {
  globalThis.fetch = realFetch;
});

async function run(token?: string) {
  const out: { status?: number; body?: unknown; nexted: boolean; identity?: unknown } = {
    nexted: false,
  };
  const res = {
    locals: {} as Record<string, unknown>,
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  };
  const req = {
    get: (name: string) =>
      name.toLowerCase() === "cf-access-jwt-assertion" ? token : undefined,
  };
  const quiet = console.error;
  console.error = () => {};
  try {
    await accessMiddleware(
      req as unknown as Request,
      res as unknown as Response,
      (() => {
        out.nexted = true;
      }) as NextFunction,
    );
  } finally {
    console.error = quiet;
  }
  out.identity = res.locals.access;
  return out;
}

test("local development with nothing set has no login check", async () => {
  assert.equal(accessRequired(), false);
  const out = await run();
  assert.equal(out.nexted, true);
});

test("a hosted server with Access settings missing rejects every request", async () => {
  process.env.ACCESS_REQUIRED = "1";
  assert.equal(accessRequired(), true);
  const out = await run(await sign({ type: "app", email: "me@example.com", sub: "user-1" }));
  assert.equal(out.nexted, false);
  assert.equal(out.status, 401);
});

test("with Access configured, a request needs a valid token", async () => {
  process.env.ACCESS_TEAM_DOMAIN = TEAM;
  process.env.ACCESS_AUD = AUD;
  assert.equal(accessRequired(), true);

  const missing = await run();
  assert.equal(missing.status, 401);
  assert.equal(missing.nexted, false);

  const garbage = await run("not-a-token");
  assert.equal(garbage.status, 401);
  assert.equal(garbage.nexted, false);

  const otherApp = await run(
    await sign({ type: "app", email: "me@example.com", sub: "user-1" }, "another-app"),
  );
  assert.equal(otherApp.status, 401);
  assert.equal(otherApp.nexted, false);

  const serviceToken = await run(await sign({ type: "app", common_name: "abc.access", sub: "" }));
  assert.equal(serviceToken.status, 401);

  const good = await run(await sign({ type: "app", email: "me@example.com", sub: "user-1" }));
  assert.equal(good.nexted, true);
  assert.equal(good.status, undefined);
  assert.deepEqual(good.identity, { email: "me@example.com", sub: "user-1" });
});
