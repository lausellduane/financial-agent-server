import assert from "node:assert/strict";
import { test } from "node:test";
import { publish, readNtfyConfig, type NtfyConfig } from "./notify.ts";

// An invented token. Nothing here is a real credential.
const TOKEN = "tk_demo0000000000000000000000000";
const CONFIG: NtfyConfig = { url: "http://127.0.0.1:2586", topic: "money-demo", token: TOKEN };
const NOTE = { title: "62% of cash is spoken for", body: "$760 free until payday.", priority: "default" as const };

type Call = { url: string; init: RequestInit };

function fake(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { calls, impl };
}

test("a notification is posted to the local server with the token, title, body, priority and link", async () => {
  const { calls, impl } = fake(() => new Response("{}", { status: 200 }));
  const result = await publish(CONFIG, { ...NOTE, priority: "high", click: "https://money.example/alert" }, impl);
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://127.0.0.1:2586/");
  assert.equal(calls[0]?.init.method, "POST");
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(headers["Content-Type"], "application/json");
  assert.equal(calls[0]?.init.redirect, "error");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    topic: "money-demo",
    title: "62% of cash is spoken for",
    message: "$760 free until payday.",
    priority: 4,
    click: "https://money.example/alert",
  });
  // The token is in the header only.
  assert.doesNotMatch(String(calls[0]?.init.body), /tk_/);
  assert.doesNotMatch(String(calls[0]?.url), /tk_/);

  const plain = fake(() => new Response("{}", { status: 200 }));
  await publish(CONFIG, NOTE, plain.impl);
  assert.deepEqual(JSON.parse(String(plain.calls[0]?.init.body)), {
    topic: "money-demo",
    title: NOTE.title,
    message: NOTE.body,
    priority: 3,
  });
});

test("a refusal is reported without the token or the server's own words", async () => {
  for (const status of [401, 403]) {
    const { impl } = fake(() => new Response(`{"error":"forbidden for ${TOKEN}"}`, { status }));
    const result = await publish(CONFIG, NOTE, impl);
    assert.deepEqual(result, {
      ok: false,
      kind: "refused",
      message: "The notification service refused the alert: it did not accept the token for this topic.",
    });
  }
  const { impl } = fake(() => new Response("oops", { status: 500 }));
  assert.deepEqual(await publish(CONFIG, NOTE, impl), {
    ok: false,
    kind: "refused",
    message: "The notification service refused the alert: it answered 500.",
  });
});

test("an unreachable server is reported without the token, whatever the error says", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    const refused = fake(() => {
      throw new Error(`connect ECONNREFUSED 127.0.0.1:2586 Authorization: Bearer ${TOKEN}`);
    });
    const result = await publish(CONFIG, NOTE, refused.impl);
    assert.deepEqual(result, { ok: false, kind: "unreachable", message: "The notification service could not be reached." });
    const slow = fake(() => {
      const error = new Error(`timed out with ${TOKEN}`);
      error.name = "TimeoutError";
      throw error;
    });
    const late = await publish(CONFIG, NOTE, slow.impl);
    assert.deepEqual(late, { ok: false, kind: "unreachable", message: "The notification service did not answer in time." });
    assert.doesNotMatch(JSON.stringify([result, late]), /tk_/);
  } finally {
    console.error = original;
  }
  assert.doesNotMatch(logged.join("\n"), /tk_/);
});

test("delivery is configured only with a local address, a topic and a token", () => {
  const env = { NTFY_URL: "http://127.0.0.1:2586/", NTFY_TOPIC: "money-demo", NTFY_TOKEN: TOKEN };
  assert.deepEqual(readNtfyConfig(env), { configured: true, config: CONFIG });
  assert.equal(readNtfyConfig({ ...env, NTFY_URL: "http://localhost:2586" }).configured, true);
  assert.equal(readNtfyConfig({ ...env, NTFY_URL: "http://[::1]:2586" }).configured, true);
  // Missing settings: not set up, and nothing wrong to report.
  for (const key of ["NTFY_URL", "NTFY_TOPIC", "NTFY_TOKEN"] as const) {
    assert.deepEqual(readNtfyConfig({ ...env, [key]: " " }), { configured: false, problem: null });
  }
  assert.deepEqual(readNtfyConfig({}), { configured: false, problem: null });
  // Present but unusable: said, without repeating the token.
  const bad: [Record<string, string>, RegExp][] = [
    [{ ...env, NTFY_URL: "https://ntfy.sh" }, /address on this machine/],
    [{ ...env, NTFY_URL: "https://ntfy.example.com" }, /address on this machine/],
    [{ ...env, NTFY_URL: "http://127.0.0.1.example.com:2586" }, /address on this machine/],
    [{ ...env, NTFY_URL: "not a url" }, /not a URL/],
    [{ ...env, NTFY_URL: "ftp://127.0.0.1" }, /http/],
    [{ ...env, NTFY_URL: `http://user:${TOKEN}@127.0.0.1:2586` }, /must not carry a login/],
    [{ ...env, NTFY_TOPIC: "money/demo" }, /letters, digits/],
  ];
  for (const [values, pattern] of bad) {
    const read = readNtfyConfig(values);
    assert.equal(read.configured, false);
    assert.match((!read.configured && read.problem) || "", pattern);
    assert.doesNotMatch(JSON.stringify(read), /tk_/);
  }
});
