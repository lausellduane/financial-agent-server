// finance-deploy and finance-autodeploy, run for real against a throwaway git
// repository. sudo, systemctl, npm, curl and the backup are stand-ins, so
// nothing leaves the temporary folder and no server is touched.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DEPLOY = path.join(HERE, "deploy", "finance-deploy.sh");
const AUTO = path.join(HERE, "deploy", "finance-autodeploy.sh");

let dir = "";
let env: NodeJS.ProcessEnv = {};
const at = (...parts: string[]) => path.join(dir, ...parts);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).trim();
}

function standIn(name: string, body: string): void {
  fs.writeFileSync(at("bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

// A new commit on the "GitHub" side. `files` are written relative to the repo.
function commit(title: string, files: Record<string, string> = { "app.txt": title }): string {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(at("work", name)), { recursive: true });
    fs.writeFileSync(at("work", name), text);
  }
  git(at("work"), "add", "-A");
  git(at("work"), "commit", "-q", "-m", title);
  git(at("work"), "push", "-q", "origin", "master");
  return git(at("work"), "rev-parse", "HEAD");
}

type Check = { name?: string; status?: string; conclusion?: string | null; slug?: string };
function checks(sha: string, runs: Check[]): void {
  fs.writeFileSync(
    at("fake", "checks", `${sha}.json`),
    JSON.stringify({
      total_count: runs.length,
      check_runs: runs.map((run) => ({
        name: run.name ?? "Test",
        status: run.status ?? "completed",
        conclusion: run.conclusion === undefined ? "success" : run.conclusion,
        app: { slug: run.slug ?? "github-actions" },
      })),
    }),
  );
}

function run(script: string, ...args: string[]): { code: number; out: string } {
  const result = spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
  return { code: result.status ?? -1, out: `${result.stdout}${result.stderr}` };
}

const running = () => git(at("code"), "rev-parse", "HEAD");
const lines = (name: string) =>
  fs.existsSync(at("fake", name)) ? fs.readFileSync(at("fake", name), "utf8").split("\n").filter(Boolean) : [];
const sent = () => lines("sent");
const state = (name: string) => (fs.existsSync(at("state", name)) ? fs.readFileSync(at("state", name), "utf8").trim() : null);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "finance-deploy-"));
  for (const name of ["bin", "fake/checks", "state", "backups"]) fs.mkdirSync(at(name), { recursive: true });
  env = {
    PATH: `${at("bin")}:${process.env.PATH ?? ""}`,
    HOME: dir,
    FAKE: at("fake"),
    CODE_DIR: at("code"),
    FINANCE_DEPLOY_CONF: at("deploy.conf"),
    GIT_CONFIG_GLOBAL: at("gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  fs.writeFileSync(at("gitconfig"), "[init]\n\tdefaultBranch = master\n[protocol \"file\"]\n\tallow = always\n");
  execFileSync("git", ["init", "-q", "--bare", at("origin.git")], { env });
  execFileSync("git", ["clone", "-q", at("origin.git"), at("work")], { env, stdio: "ignore" });
  commit("First commit");
  execFileSync("git", ["clone", "-q", at("origin.git"), at("code")], { env });

  fs.writeFileSync(
    at("deploy.conf"),
    [
      `CODE="${at("code")}"`,
      `ENVFILE="${at("finance.env")}"`,
      `BACKUPS="${at("backups")}"`,
      `STATE="${at("state")}"`,
      `BACKUP="${at("bin", "finance-backup")}"`,
      `DEPLOY="${DEPLOY}"`,
      'GITHUB_REPO="example/finance"',
      'GITHUB_API="https://api.github.test"',
      "WAIT=1",
    ].join("\n"),
  );
  fs.writeFileSync(at("finance.env"), "NTFY_URL=http://ntfy.test\nNTFY_TOPIC=money-demo\nNTFY_TOKEN=tk_demo\n");

  standIn("id", 'if [[ "${1:-}" == "-u" ]]; then echo 0; else /usr/bin/id "$@"; fi');
  // sudo -u NAME -H command...  runs the command as whoever runs the test.
  standIn("sudo", 'shift 3; exec "$@"');
  standIn("npm", 'echo "npm $*" >> "$FAKE/calls"');
  standIn("systemctl", 'echo "systemctl $*" >> "$FAKE/calls"');
  standIn("sleep", ":");
  standIn("finance-backup", 'echo "backup at $(git -C "$CODE_DIR" rev-parse HEAD)" >> "$FAKE/calls"; touch "$(dirname "$FAKE")/backups/ledger-2026-12-30_1500.db.gz"');
  // The app answers unless the commit it runs is listed in fake/bad. GitHub
  // answers from fake/checks unless fake/github-down exists. ntfy records.
  standIn(
    "curl",
    `url=""; body=""; priority=""; config=""
while (( $# )); do
  case "$1" in
    -K) config="$(cat)"; shift 2 ;;
    -H) [[ "$2" == Priority:* ]] && priority="\${2#Priority: }"; shift 2 ;;
    --data-binary) body="$2"; shift 2 ;;
    -o|-m|-w) shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */api/report)
    head="$(git -C "$CODE_DIR" rev-parse HEAD)"
    if grep -qxF "$head" "$FAKE/bad" 2>/dev/null; then printf 000; exit 7; fi
    printf 401 ;;
  https://api.github.test/*)
    [[ -f "$FAKE/github-down" ]] && exit 7
    echo "$url" >> "$FAKE/asked"
    sha="\${url#*/commits/}"; sha="\${sha%%/*}"
    cat "$FAKE/checks/$sha.json" 2>/dev/null || echo '{"total_count":0,"check_runs":[]}' ;;
  http://ntfy.test/*)
    [[ "$config" == *"Bearer tk_demo"* ]] || { echo "no token" >> "$FAKE/sent"; exit 0; }
    echo "$priority|$url|$body" >> "$FAKE/sent" ;;
  *) exit 6 ;;
esac`,
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- finance-deploy ----

test("finance-deploy with no argument moves to the newest commit, after a backup", () => {
  const first = running();
  const next = commit("Second commit");
  const result = run(DEPLOY);
  assert.equal(result.code, 0);
  assert.match(result.out, /Updated to [0-9a-f]{7} Second commit and running\./);
  assert.equal(running(), next);
  // The backup is taken while the old commit is still the one running.
  assert.deepEqual(lines("calls").slice(0, 3), [`backup at ${first}`, "npm ci --omit=dev --no-audit --no-fund --loglevel=error", "systemctl restart finance"]);
  assert.match(run(DEPLOY).out, /Already up to date\./);
});

test("finance-deploy deploys exactly the commit it is given", () => {
  const second = commit("Second commit");
  commit("Third commit");
  assert.equal(run(DEPLOY, second).code, 0);
  assert.equal(running(), second);
});

test("finance-deploy refuses a commit that is not a full id, not on the branch, or behind", () => {
  const first = running();
  const second = commit("Second commit");
  assert.equal(run(DEPLOY, second.slice(0, 7)).code, 1);
  assert.equal(run(DEPLOY, "0".repeat(40)).code, 1);
  // A commit that exists but is on another branch.
  git(at("work"), "checkout", "-q", "-b", "side");
  fs.writeFileSync(at("work", "side.txt"), "x");
  git(at("work"), "add", "-A");
  git(at("work"), "commit", "-q", "-m", "On a side branch");
  const side = git(at("work"), "rev-parse", "HEAD");
  git(at("work"), "push", "-q", "origin", "side");
  git(at("code"), "fetch", "-q", "origin", "side");
  assert.equal(run(DEPLOY, side).code, 1);
  assert.equal(running(), first);
  // Going backwards is not a deploy.
  assert.equal(run(DEPLOY, second).code, 0);
  const back = run(DEPLOY, first);
  assert.equal(back.code, 1);
  assert.equal(running(), second);
  assert.deepEqual(lines("calls").filter((line) => line.startsWith("backup")).length, 1);
});

test("finance-deploy goes back when the new commit does not start", () => {
  const first = running();
  const bad = commit("Broken commit");
  fs.writeFileSync(at("fake", "bad"), `${bad}\n`);
  const result = run(DEPLOY);
  assert.equal(result.code, 3);
  assert.match(result.out, /It did not come back on [0-9a-f]{7} Broken commit\. Going back to [0-9a-f]{7} First commit\./);
  assert.match(result.out, /Back on [0-9a-f]{7} First commit and running\./);
  assert.equal(running(), first);
  assert.equal(lines("calls").filter((line) => line === "systemctl restart finance").length, 2);
});

test("finance-deploy says so when the previous commit does not start either", () => {
  const first = running();
  const bad = commit("Broken commit");
  fs.writeFileSync(at("fake", "bad"), `${bad}\n${first}\n`);
  const result = run(DEPLOY);
  assert.equal(result.code, 4);
  assert.match(result.out, /did not come back on the previous commit either/);
  assert.equal(running(), first);
});

// ---- finance-autodeploy ----

test("while off, nothing is checked or deployed; on and off are remembered", () => {
  const first = running();
  const next = commit("Second commit");
  checks(next, [{}]);
  assert.match(run(AUTO, "status").out, /Automatic deploy: off/);
  assert.equal(run(AUTO, "run").code, 0);
  assert.equal(running(), first);
  assert.deepEqual(lines("asked"), []);
  assert.match(run(AUTO, "on").out, /Automatic deploy is on/);
  assert.match(run(AUTO, "status").out, /Automatic deploy: on/);
  assert.match(run(AUTO, "off").out, /Automatic deploy is off/);
  run(AUTO, "run");
  assert.equal(running(), first);
  assert.equal(run(AUTO, "nonsense").code, 1);
});

test("a commit whose check passed is deployed and the phone is told", () => {
  run(AUTO, "on");
  const next = commit("Add a thing");
  checks(next, [{}]);
  const result = run(AUTO, "run");
  assert.equal(result.code, 0);
  assert.equal(running(), next);
  assert.deepEqual(sent(), [`default|http://ntfy.test/money-demo|Deployed ${next.slice(0, 7)}: Add a thing`]);
  assert.match(lines("asked")[0] ?? "", new RegExp(`/repos/example/finance/commits/${next}/check-runs\\?check_name=Test`));
  const status = run(AUTO, "status").out;
  assert.match(status, new RegExp(`Running: ${next.slice(0, 7)} Add a thing`));
  assert.match(status, new RegExp(`Last: \\S+  Deployed ${next.slice(0, 7)}: Add a thing`));
});

test("with nothing new, GitHub's checks are not asked for and nothing is sent", () => {
  run(AUTO, "on");
  assert.equal(run(AUTO, "run").code, 0);
  assert.deepEqual(lines("asked"), []);
  assert.deepEqual(sent(), []);
  assert.deepEqual(lines("calls"), []);
});

test("a check that is running, missing or from another app is waited for", () => {
  run(AUTO, "on");
  const first = running();
  const next = commit("Second commit");
  for (const runs of [[], [{ status: "in_progress", conclusion: null }], [{ slug: "someone-else" }], [{ name: "Lint" }]] as Check[][]) {
    checks(next, runs);
    assert.match(run(AUTO, "run").out, /is waiting for its Test check/);
    assert.equal(running(), first);
  }
  // One finished run and one still going: not yet.
  checks(next, [{}, { status: "queued", conclusion: null }]);
  run(AUTO, "run");
  assert.equal(running(), first);
  assert.deepEqual(sent(), []);
  // After an hour of waiting the owner is told, once.
  fs.writeFileSync(at("state", "ahead"), `${next} ${Math.floor(Date.now() / 1000) - 3700}\n`);
  run(AUTO, "run");
  run(AUTO, "run");
  assert.deepEqual(sent(), [`default|http://ntfy.test/money-demo|${next.slice(0, 7)} has waited over an hour for its Test check, so it is not deployed.`]);
  // Then it passes.
  checks(next, [{}]);
  run(AUTO, "run");
  assert.equal(running(), next);
});

test("a failed check holds the commit and is reported once", () => {
  run(AUTO, "on");
  const first = running();
  const next = commit("Second commit");
  for (const conclusion of ["failure", "cancelled", "timed_out"]) {
    checks(next, [{ conclusion }]);
    run(AUTO, "run");
    assert.equal(running(), first);
  }
  // A passing run beside a failed one is still a failure.
  checks(next, [{}, { conclusion: "failure" }]);
  run(AUTO, "run");
  assert.equal(running(), first);
  assert.deepEqual(sent(), [`default|http://ntfy.test/money-demo|${next.slice(0, 7)} is held: its Test check failed.`]);
  assert.match(run(AUTO, "status").out, /is held: its Test check failed/);
  // The run is done again on GitHub and passes.
  checks(next, [{}]);
  run(AUTO, "run");
  assert.equal(running(), next);
});

test("when GitHub cannot be reached nothing is deployed, and the owner is told after an hour", () => {
  run(AUTO, "on");
  const first = running();
  const next = commit("Second commit");
  checks(next, [{}]);
  fs.writeFileSync(at("fake", "github-down"), "");
  assert.match(run(AUTO, "run").out, /GitHub could not be reached/);
  assert.equal(running(), first);
  assert.deepEqual(sent(), []);
  fs.writeFileSync(at("state", "ahead"), `${next} ${Math.floor(Date.now() / 1000) - 3700}\n`);
  run(AUTO, "run");
  run(AUTO, "run");
  assert.deepEqual(sent(), ["default|http://ntfy.test/money-demo|master has been ahead of the server for over an hour and GitHub cannot be reached."]);
  // An answer that is not what GitHub sends is not a pass either.
  fs.rmSync(at("fake", "github-down"));
  fs.writeFileSync(at("fake", "checks", `${next}.json`), "<html>rate limited</html>");
  run(AUTO, "run");
  assert.equal(running(), first);
});

test("only the commit that was checked is deployed when another lands meanwhile", () => {
  run(AUTO, "on");
  const second = commit("Second commit");
  checks(second, [{}]);
  // The stand-in for the backup runs just before the code changes: a third
  // commit reaches the branch at that moment.
  standIn("finance-backup", `echo backup >> "$FAKE/calls"; cd "${at("work")}" && echo late > late.txt && git add -A && git commit -q -m "Third commit" && git push -q origin master`);
  run(AUTO, "run");
  assert.equal(running(), second);
  const third = git(at("work"), "rev-parse", "HEAD");
  assert.notEqual(third, second);
  // The third has no check yet, so it waits.
  run(AUTO, "run");
  assert.equal(running(), second);
});

test("a commit that does not start is undone, reported, and not tried again until a newer one", () => {
  run(AUTO, "on");
  const first = running();
  const bad = commit("Broken commit");
  checks(bad, [{}]);
  fs.writeFileSync(at("fake", "bad"), `${bad}\n`);
  run(AUTO, "run");
  assert.equal(running(), first);
  assert.deepEqual(sent(), [`high|http://ntfy.test/money-demo|${bad.slice(0, 7)} did not start. Back on ${first.slice(0, 7)}.`]);
  assert.equal(state("skip"), bad);
  assert.match(run(AUTO, "status").out, new RegExp(`Will not retry: ${bad.slice(0, 7)}`));
  // The next checks leave it alone.
  const restarts = lines("calls").filter((line) => line.startsWith("systemctl")).length;
  run(AUTO, "run");
  run(AUTO, "run");
  assert.equal(lines("calls").filter((line) => line.startsWith("systemctl")).length, restarts);
  assert.equal(sent().length, 1);
  assert.match(run(AUTO, "status").out, /Automatic deploy: on/);
  // A fix arrives and passes.
  const fix = commit("Fix it");
  checks(fix, [{}]);
  run(AUTO, "run");
  assert.equal(running(), fix);
  assert.equal(state("skip"), null);
  assert.equal(sent()[1], `default|http://ntfy.test/money-demo|Deployed ${fix.slice(0, 7)}: Fix it`);
});

test("when going back fails too, automatic deploy turns itself off and names the backup", () => {
  run(AUTO, "on");
  const first = running();
  const bad = commit("Broken commit");
  checks(bad, [{}]);
  fs.writeFileSync(at("fake", "bad"), `${bad}\n${first}\n`);
  run(AUTO, "run");
  assert.match(run(AUTO, "status").out, /Automatic deploy: off/);
  assert.equal(sent().length, 1);
  assert.match(
    sent()[0] ?? "",
    new RegExp(`^high\\|http://ntfy.test/money-demo\\|Automatic deploy is off: the server did not start on ${bad.slice(0, 7)} or ${first.slice(0, 7)}\\. Backup: .*ledger-2026-12-30_1500\\.db\\.gz$`),
  );
  // Off means off: a good commit is not picked up.
  fs.writeFileSync(at("fake", "bad"), "");
  const fix = commit("Fix it");
  checks(fix, [{}]);
  run(AUTO, "run");
  assert.equal(running(), first);
});

test("the message says when the server's own commands changed", () => {
  run(AUTO, "on");
  const next = commit("Change the setup", { "deploy/setup-vultr.sh": "echo new" });
  checks(next, [{}]);
  run(AUTO, "run");
  assert.deepEqual(sent(), [
    `default|http://ntfy.test/money-demo|Deployed ${next.slice(0, 7)}: Change the setup The server's own commands changed: run the setup script again.`,
  ]);
  // A change to the folder's README is not a change to a command.
  const docs = commit("Change the docs", { "deploy/README.md": "words" });
  checks(docs, [{}]);
  run(AUTO, "run");
  assert.equal(sent()[1], `default|http://ntfy.test/money-demo|Deployed ${docs.slice(0, 7)}: Change the docs`);
});

test("with no ntfy set up, deploys still happen and the outcome is in the log", () => {
  fs.writeFileSync(at("finance.env"), "ACCESS_AUD=x\n");
  run(AUTO, "on");
  const next = commit("Second commit");
  checks(next, [{}]);
  const result = run(AUTO, "run");
  assert.equal(running(), next);
  assert.deepEqual(sent(), []);
  assert.match(result.out, new RegExp(`Deployed ${next.slice(0, 7)}: Second commit`));
});

test("a notification never carries the token on the command line", () => {
  // The stand-in records a message only when the token arrived on curl's input.
  run(AUTO, "on");
  const next = commit("Second commit");
  checks(next, [{}]);
  run(AUTO, "run");
  assert.equal(sent().length, 1);
  assert.ok(!sent().includes("no token"));
  assert.ok(!fs.readFileSync(AUTO, "utf8").includes('-H "Authorization'));
});
