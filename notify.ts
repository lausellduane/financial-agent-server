// Publishes a notification to ntfy on this same machine. The address must be
// a local one, so an alert never leaves the server to be sent. The token is
// kept out of every error and log text.

export type NtfyConfig = {
  // The server's root, such as http://127.0.0.1:2586
  url: string;
  topic: string;
  token: string;
};

export type Notification = {
  title: string;
  body: string;
  priority: "default" | "high";
  // Opened when the notification is tapped.
  click?: string;
};

export type PublishResult =
  | { ok: true }
  // refused: ntfy answered and said no. unreachable: no answer.
  | { ok: false; kind: "refused" | "unreachable"; message: string };

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TOPIC = /^[-_A-Za-z0-9]{1,64}$/;
const TIMEOUT_MS = 10_000;

export type NtfyConfigRead =
  | { configured: true; config: NtfyConfig }
  // `problem` says what is wrong with settings that are present but unusable.
  | { configured: false; problem: string | null };

// Reads NTFY_URL, NTFY_TOPIC and NTFY_TOKEN. With any of them missing,
// delivery is simply not set up.
export function readNtfyConfig(env: Record<string, string | undefined> = process.env): NtfyConfigRead {
  const url = env.NTFY_URL?.trim() ?? "";
  const topic = env.NTFY_TOPIC?.trim() ?? "";
  const token = env.NTFY_TOKEN?.trim() ?? "";
  if (!url || !topic || !token) return { configured: false, problem: null };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { configured: false, problem: "NTFY_URL is not a URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { configured: false, problem: "NTFY_URL must start with http:// or https://." };
  }
  if (!LOCAL_HOSTS.has(parsed.hostname)) {
    return { configured: false, problem: "NTFY_URL must be an address on this machine, such as http://127.0.0.1:2586." };
  }
  if (parsed.username || parsed.password) {
    return { configured: false, problem: "NTFY_URL must not carry a login. The token goes in NTFY_TOKEN." };
  }
  if (!TOPIC.test(topic)) {
    return { configured: false, problem: "NTFY_TOPIC may hold letters, digits, - and _ only." };
  }
  return { configured: true, config: { url: parsed.origin, topic, token } };
}

export async function publish(
  config: NtfyConfig,
  note: Notification,
  fetchImpl: typeof fetch = fetch,
): Promise<PublishResult> {
  let response: Response;
  try {
    response = await fetchImpl(`${config.url}/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify({
        topic: config.topic,
        title: note.title,
        message: note.body,
        priority: note.priority === "high" ? 4 : 3,
        ...(note.click ? { click: note.click } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    // The error's own text is not used: it can quote the request.
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return {
      ok: false,
      kind: "unreachable",
      message: timedOut
        ? "The notification service did not answer in time."
        : "The notification service could not be reached.",
    };
  }
  if (response.ok) return { ok: true };
  const reason =
    response.status === 401 || response.status === 403
      ? "it did not accept the token for this topic"
      : `it answered ${response.status}`;
  return { ok: false, kind: "refused", message: `The notification service refused the alert: ${reason}.` };
}
