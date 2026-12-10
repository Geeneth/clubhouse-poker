# Clubhouse Poker: agent rules

Clubhouse Poker is Texas Hold'em played like a Jackbox party game: a shared table screen, with each player's phone as their private hand. Couch mode first.

## Before any work

Read `/context/vision.md` and `/context/spec.md` in full. They describe the game and are owned by Geeneth. They are read-only: never edit them.

## Rules every agent follows

1. **Never edit `docs/invariants.md` or anything in `tests/locked/`.** If a change seems to conflict with an invariant or a locked test, your code is wrong. Stop and ask rather than editing them.
2. **One ticket per branch,** named after the ticket, like `CLB-12-hand-evaluator`. Never work on `main` or `develop` directly; branch from an up-to-date `develop` (see Branch below).
3. **Start every commit message with the ticket ID,** like `CLB-12: Add hand evaluator`.
4. **Every change comes with tests.** Put them next to the code (`*.test.ts`). Do not put them in `tests/locked/`.
5. **Game rules live in the engine package** (`packages/engine`). The server and web app never re-implement them.
6. **The engine stays pure:** no networking, no clocks, no global state, and randomness (shuffles) is passed in.
7. **Hidden cards never leave the server** except to their owner. See `docs/invariants.md`.
8. Ask before making big stack decisions (new frameworks, new runtime dependencies of note).

## Branch

All ticket branches start from an up-to-date `develop`, and all pull requests go into `develop`. Only Geeneth updates `main`, by merging `develop` into it.

## Repo layout

```
CLAUDE.md                  these rules
docs/invariants.md         rules that must always hold (read-only)
tests/locked/              tests owned by Geeneth (read-only)
packages/engine/           pure game rules, no networking
packages/server/           game server: authoritative state, WebSockets (ws)
packages/web/              Svelte 5 + Vite app: table screen (/) and phone controller (/play/)
packages/e2e/              Playwright browser tests, with scripted table and phone bots
assets/                    brand assets (logo)
render.yaml                the Render blueprint (one web service, deploys from main)
docs/deploy.md             how to create and check the Render service
```

## Commands

Requires Node 22+ and pnpm.

```
pnpm install      install dependencies
pnpm test         run all tests (every package and tests/locked; it runs a build first)
pnpm typecheck    typecheck every package
pnpm dev          run the game server and Vite together (/ws is proxied to the server)
pnpm build        build the web app
pnpm start        serve the built pages and /ws on one port (run pnpm build first)
pnpm test:e2e     run the Playwright browser tests
```

Before the first `pnpm test:e2e` on a machine, install the browser: `pnpm --filter @clubhouse/e2e exec playwright install chromium`.

## Deploying

The game runs on Render as one web service (see `render.yaml` and `docs/deploy.md`). The server listens on `0.0.0.0` and the `PORT` Render gives it. `/healthz` is Render's health check: it must never return any game data.
