# CLAUDE.md

Standing rules for Claude Code in this repository.

## How work gets done

Duane asks for a change in a Claude Code session. Claude makes it on a branch and opens a pull request against `master`.

- **Small changes** (a rule fix, a bug, a doc) go straight to a pull request.
- **Larger changes** are planned first with OpenSpec: a proposal pull request that adds only `openspec/changes/<change-id>/`, which Duane approves by merging. The change is then built from that folder's `tasks.md`, ticking tasks off as they are done. See [`openspec/README.md`](openspec/README.md).
- If a requirement is unclear, ask in the session. Do not guess.

There is no `@claude` issue flow, no automation that starts work from a merged folder, and no local builder. Those were retired in December 2026.

## Merging and deploying

- Never push to `master`, and never force-push.
- Merge a pull request only when Duane says to in the session, for the pull requests he names. One go-ahead covers those pull requests only.
- `master` is protected: a pull request cannot merge until its `Test` check passes. Do not change that protection.
- The app runs on Duane's Vultr server, from `master`. While `finance-autodeploy` is on, the server deploys a merge by itself within about ten minutes, once the merge commit's `Test` check passes, and Duane's phone is told. So a merge is a deploy: say so when asking to merge, and check the server afterwards.
- While it is off or not installed, `ssh root@SERVER finance-deploy` updates the server, and only when Duane says to.
- A change to a script in `deploy/` reaches the server's commands only when the setup script is run again, which needs Duane's word. [`deploy/README.md`](deploy/README.md) has the rest.
- Never change repository secrets, and never read or print the values in the server's `/etc/finance.env`.
- You may create and edit files under `.github/workflows/` when the request needs it.

## Models and tests

- Do not make live AI or model calls in tests. Inject fakes or stubs (see `llm.test.ts` and `setCompleteChatForTests` in `llm.ts`).
- Leave model defaults unchanged unless Duane asks for a change. That includes `LLM_PROVIDER`, `OLLAMA_MODEL`, `WORKERS_AI_MODEL` / `DEFAULT_WORKERS_AI_MODEL` (`@cf/meta/llama-3.1-8b-instruct-fast`), `WORKERS_AI_TEMPERATURE` (0), and `WORKERS_AI_MAX_TOKENS` (2048).

## Stack

This is the API for a personal finance agent, for one person: Duane. It runs as a Node/Express server on his own Vultr machine, behind Cloudflare Access. There is no Cloudflare Worker build any more.

- **Runtime:** Node 22.13 or newer (Express in `server.ts`, default port 4000). CI uses Node 22.
- **Language:** TypeScript ESM (`"type": "module"` in `package.json`, `module`/`moduleResolution` `nodenext` in `tsconfig.json`). Import local files with a `.js` specifier in production modules (for example `import { accessRequired } from "./access.js"`). Tests import `.ts` sources directly.
- **App code:** CSV upload and statement parsing, a ledger, category rules (`CATEGORY_RULES_VERSION` in `categories.ts`), spend/income totals, and a question-answering path that calls an LLM.
- **Ledger:** one SQLite database through `node:sqlite`. The rules are in `ledger-store.ts`, the database in `node-ledger.ts`. `LEDGER_DB` names the file; unset, the ledger is in memory. There is one ledger, not one per identity.
- **Model:** Ollama by default, for local development. The hosted server sets `LLM_PROVIDER=workers-ai`, which calls Workers AI over its web API.
- **Auth:** Cloudflare Access JWT checks in `access.ts`, enforced when Access is configured or `ACCESS_REQUIRED=1`. Plain local development has no check.
- **Settings:** read from the environment. `deploy/README.md` lists them. Never commit real values.
- **Tooling:** `tsx`, `typescript` and `vitest`. There is no ESLint or Prettier config in this repo.

Useful scripts and commands:

- `npm start` — run the server (`tsx server.ts`).
- `npm test` and `npx tsc --noEmit` — see below.

## Test commands

Run these from the repo root after `npm ci`. CI (`Test` in `.github/workflows/ci.yml`) runs both, in this order:

```bash
npm test
npx tsc --noEmit
```

- `npm test` runs two sets of tests, both on Node:
  - `tsx --test` on the `*.test.ts` files in the repo root, listed in the `test` script. `deploy.test.ts` runs the two deploy scripts in `deploy/` with `bash` against a throwaway git repository, with stand-ins for `sudo`, `systemctl`, `npm` and `curl`.
  - `vitest run` on the specs in `test/` (`test/api.spec.ts`, `test/spend.spec.ts`). These drive the real Express app over HTTP through `test/harness.ts`, with Access switched on.
- `npx tsc --noEmit` is the typecheck. `tsconfig.json` is `strict` (plus `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`) and excludes `node_modules`, `dist`, `test`, and `**/*.test.ts`.

Both must pass before you open a PR. If you add a root test file, also add it to the `tsx --test` list in the `test` script.

## Code style

Match the file you are editing. Do not reformat unrelated code, and do not add a linter or formatter unless the change says to.

- TypeScript, 2-space indent, double quotes, semicolons.
- `verbatimModuleSyntax` is on: use `import type` for type-only imports.
- Prefer named exports, `const` types, and early returns. Keep comments short and only where they explain a non-obvious rule.
- New tests should follow the nearest existing test file: `node:test` plus `node:assert/strict` for the root test files, Vitest (`describe` / `it` / `expect`) for the specs in `test/`. Stub LLM calls; do not hit a live model.
