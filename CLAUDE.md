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
- Merge a pull request, or deploy, only when Duane says to in the session, for the pull requests he names. One go-ahead covers those pull requests only.
- The app runs on Duane's Vultr server, from `master`. After a merge he has approved, `ssh root@SERVER finance-deploy` updates it. [`deploy/README.md`](deploy/README.md) has the rest.
- Never change repository secrets, and never read or print the values in the server's `/etc/finance.env`.
- You may create and edit files under `.github/workflows/` when the request needs it.

## Models and tests

- Do not make live AI or model calls in tests. Inject fakes or stubs (see `llm.test.ts` and `setCompleteChatForTests` in `llm.ts`).
- Leave model defaults unchanged unless Duane asks for a change. That includes `LLM_PROVIDER`, `OLLAMA_MODEL`, `WORKERS_AI_MODEL` / `DEFAULT_WORKERS_AI_MODEL` (`@cf/meta/llama-3.1-8b-instruct-fast`), `WORKERS_AI_TEMPERATURE` (0), `WORKERS_AI_MAX_TOKENS` (2048), and the wrangler `ai` binding.

## Stack

This is the API for a personal finance agent, for one person: Duane. It runs as a Node/Express server on his own Vultr machine. A Cloudflare Worker build of the same modules is still in the repository and is being retired; do not add to it.

- **Runtimes:** Node (Express in `server.ts`, default port 4000) and Cloudflare Workers (`worker.ts`). CI uses Node 22. The Worker is a paid-plan Durable Object app (`Ledger`, SQLite storage) with a Workers AI binding. `wrangler.jsonc` sets `workers_dev` and `preview_urls` to false; the UI calls this Worker through a same-origin service binding.
- **Language:** TypeScript ESM (`"type": "module"` in `package.json`, `module`/`moduleResolution` `nodenext` in `tsconfig.json`). Import local files with a `.js` specifier in production modules (for example `import { onWorkers } from "./access.js"`). Tests often import `.ts` sources directly.
- **App code:** CSV upload and statement parsing, a ledger, category rules (`CATEGORY_RULES_VERSION` in `categories.ts`), spend/income totals, and a question-answering path that calls an LLM. The model provider is Workers AI on Workers and Ollama on Node, unless `LLM_PROVIDER` overrides it.
- **Hosted Node server:** the Node listener can also run as the real server (see `deploy/README.md`): `LEDGER_DB` keeps the ledger in a SQLite file, `LLM_PROVIDER=workers-ai` calls Workers AI over its web API, and Access is checked when it is configured or `ACCESS_REQUIRED=1`. The ledger rules for both runtimes are in `ledger-store.ts`.
- **Auth:** Cloudflare Access JWT checks in `access.ts`. Local Worker secrets are named in `.dev.vars.example`; do not commit `.dev.vars` or real secret values.
- **Tooling:** `tsx`, `typescript`, `vitest` with `@cloudflare/vitest-plugin`, and `wrangler`. There is no ESLint or Prettier config in this repo.

Useful scripts and commands (from `package.json` and CI):

- `npm start` — run the Node server (`tsx server.ts`).
- `npm run dev:worker` — `wrangler dev`.
- `npm test`, `npx tsc --noEmit`, and `npm run check:worker` — see below.

## Test commands

Run these from the repo root after `npm ci` (or `npm install`). CI (`Test` in `.github/workflows/ci.yml`) runs all three, in this order:

```bash
npm test
npx tsc --noEmit
npm run check:worker
```

- `npm test` runs the Node tests first, then the Workers tests:
  - Node: `tsx --test` on `workers-ai-text.test.ts`, `parse-csv.test.ts`, `llm.test.ts`, `indexes.test.ts`, `monthly-spend.test.ts`, `spend-cents.test.ts`, `node-spend.test.ts`, `node-ledger.test.ts`, and `access.test.ts`.
  - Workers: `vitest run`, which loads `vitest.config.ts` and the specs in `test/` (`test/api.spec.ts`, `test/spend.spec.ts`).
- `npx tsc --noEmit` is the typecheck. There is no `typecheck` npm script; this is the command CI uses. `tsconfig.json` is `strict` (plus `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`) and excludes `node_modules`, `dist`, `test`, and `**/*.test.ts`.
- `npm run check:worker` is `wrangler deploy --dry-run --outdir dist`. It bundles the Worker and validates `wrangler.jsonc` without publishing and without Cloudflare credentials.

All three must pass before you open a PR. If you add a Node test file, also add it to the `tsx --test` list in the `test` script.

## Code style

Match the file you are editing. Do not reformat unrelated code, and do not add a linter or formatter unless the change says to.

- TypeScript, 2-space indent, double quotes, semicolons.
- `verbatimModuleSyntax` is on: use `import type` for type-only imports.
- Prefer named exports, `const` types, and early returns. Keep comments short and only where they explain a non-obvious rule.
- New tests should follow the nearest existing test file: `node:test` plus `node:assert/strict` for Node tests, Vitest (`describe` / `it` / `expect`) for Workers tests. Stub LLM calls; do not hit a live model.
