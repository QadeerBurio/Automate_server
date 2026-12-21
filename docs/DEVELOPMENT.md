# DEVELOPMENT.md — Autonomous DevOS implementation progress

Last updated: 2026-12-20. This file is the single source of truth for what is built, what is verified, and what is not built yet.

## Layout

```
packages/shared   Task state machine, permissions/RBAC, command policy, merge policy, shared types (no deps)
packages/engine   Execution engine used by BOTH the cloud worker and the local agent:
                  Claude Code adapter (Agent SDK), tool guard, git workspaces, check runner,
                  agent prompts + structured-output schemas, the task pipeline
backend           Express API, MongoDB models, orchestrator/scheduler, BullMQ cloud worker,
                  Socket.IO (dashboard + local agents), GitHub service, webhooks, reports, notifications
local-agent       Windows/any-OS agent: authenticates with a machine token, runs jobs in git worktrees
frontend          Next.js 16 dashboard (App Router, Tailwind v4, TanStack Query, Zustand, Recharts, Socket.IO)
tests             End-to-end test across backend + local agent + engine + git
```

## How a task flows

1. `POST /api/tasks` → task `PENDING` → `QUEUED`, branch name `devos/<slug>-<id>` assigned.
2. Scheduler (`orchestrator/coordinator.ts › dispatch`) picks queued tasks by priority/age, respecting
   dependencies, per-project `maxConcurrentTasks`, `GLOBAL_CONCURRENCY` and machine capacity.
   - cloud → BullMQ `execution` queue → worker → sandboxed runner (process or Docker)
   - local → offered to the project's machine over Socket.IO (`job:offer`, acked)
3. Engine pipeline (`packages/engine/src/pipeline.ts`), in an isolated workspace
   (worktree for local, fresh clone for cloud):
   PLANNING (read-only planning agent, JSON-schema output) → RUNNING (coding agent, optional testing agent)
   → TESTING (install/lint/typecheck/test/build) → repair loop (debugging agent, max `maxRepairAttempts`, default 3)
   → REVIEWING (independent read-only review in a fresh session; critical finding = fail; one fix round)
   → documentation agent (optional) → commit → push → **remote ref read back to verify**.
4. Every status change goes through `transitionTask` (validated by the shared state machine, atomic on `status`).
   Events from a machine are applied strictly in order per task.
5. Backend: verified push → create/find PR (verifies branch SHA on GitHub) → `evaluateMerge`:
   CI state + PR mergeability + reviews + platform approval → `WAITING_FOR_APPROVAL` / `MERGING` → `COMPLETED`,
   or `NEEDS_ATTENTION` on CI failure. Re-evaluated by webhooks and a 2-minute poller.
6. Report generated from recorded facts only (a check that did not run is reported "not run").

## Phase status

| Phase | Status | Notes |
|---|---|---|
| 1 Foundation | Done | Auth (bootstrap admin, JWT HS256, bcrypt 12), RBAC, projects, dashboard layout |
| 2 Claude Code integration | Done, **live-verified** | Agent SDK `query()` adapter; local agent; machine registration; live events. Real planning and coding sessions ran on 2026-12-20 (see below) |
| 3 Agent orchestration | Done | 6 agents, state machine, BullMQ worker, retry/repair limits, pause/resume/cancel, dependencies, mid-session approval of risky commands |
| 4 GitHub integration | Implemented, **not verified against real GitHub** | App or token auth, branches, commits, PRs, CI checks, merge (SHA-pinned), re-run, deployments, webhooks |
| 5 Quality control | Done | Checks, auto-debug loop, independent review, merge eligibility, approvals |
| 6 Reports & monitoring | Done | Live logs, reports, cost, notifications, audit log, Prometheus `/metrics`, `/ready`, optional OpenTelemetry (OTLP) and Sentry |
| 7 Cloud execution | Done; Docker driver **not run here** | `CLOUD_SANDBOX`: `process` (separate runner process, default) or `docker` (container per task: memory/CPU/PID limits, all capabilities dropped, no-new-privileges, chosen network). Process driver tested; no Docker on this PC |
| 8 Production readiness | Done; images **not built here** | `deploy/` Dockerfiles (backend, frontend, runner), `deploy/docker-compose.prod.yml`, `scripts/db/backup.mjs` (mongodump with rotation), agent version check and opt-in self-update |

## Verification (actually executed, 2026-12-20)

`npm test`: **92 tests in 6 files, all passing** (re-verified 2026-12-20, three clean runs; includes 5 real Redis/BullMQ tests).

- shared: 39.
- engine: 19, including 5 sandbox-runner tests with a real child process and real git, plus the schema-compatibility and usage-limit tests.
- backend: 22, on real MongoDB. Covers the risky-command approval round-trip, a forbidden policy, a wrong executor, `/ready`, `/metrics` and the agent-update flag.
- e2e: 2, using the real API, Socket.IO, Mongo, local agent and git.

The AI provider is scripted in the automated tests.

`npm run build`: all workspaces compile, and Next.js builds all 13 routes.

**Live run on this PC.** MongoDB ran from the cached 8.3 binary with its data in `.devos-data/`. Backend, dashboard and local agent were started from the builds.

- `/health` and `/ready` (Mongo connected) responded, and dashboard `/login` returned HTTP 200.
- Admin bootstrapped, machine registered, agent connected (online, v0.2.0).
- A real task ran on `.devos-data/repos/demo`:
  1. Real Claude Code planning produced a 3-step plan.
  2. The real coding agent added `multiply()` and 4 tests in an isolated worktree.
  3. `npm test` actually ran and passed (5/5).
  4. The review agent was stopped by the Claude plan's 5-hour usage limit.
  5. The task ended truthfully (no success claimed) and the workspace was kept.
- The live run found two bugs, both now fixed with regression tests:
  1. The agent never started from a folder containing a space (URL-encoded path compare).
  2. The Claude CLI rejected zod's draft 2020-12 JSON Schema. It is now draft-07 without `$schema`.
- Usage-limit errors now end as `NEEDS_ATTENTION` with "retry after reset" instead of `FAILED`.

## Not verified / open items

See [FINAL-VERIFICATION.md](FINAL-VERIFICATION.md) (updated 2026-12-22) for the full verification record. Still open:

1. **GitHub**: never run against GitHub; no credentials configured. A full cloud task in a container therefore has not run (the sandbox itself is verified live).
2. **Atlas**: migration script ready (`scripts\db\migrate-atlas.ps1`), not run: Atlas refuses this PC's IP.
3. Destructive-command approval: covered by automated tests only, not yet seen in a live session.
4. Cloud worker is single-process: the in-flight guard and cloud cancel work within one backend process.
5. Frontend keeps the JWT in sessionStorage.
6. Two simultaneous AI tasks and completion after pause/resume: not yet run live (Claude usage limit).

Done 2026-12-21/22: Docker stack built and running, 25/25 live sandbox checks, image secret scan, restart-recovery fix (`reconcileMachineTasks`), backups run on battery, isolated restore test.

## Security decisions

- Repo content is untrusted: agents get a prompt-injection guard, `settingSources: []` (repo `.claude` hooks don't run) unless the project opts in, WebFetch/WebSearch denied, unknown tools denied.
- Every file tool path must be inside the task workspace; `.git/` and `.env*` writes denied.
- Agent shells get an allow-listed env (PATH, temp dirs, Claude credentials only). Project secrets go to check commands only.
- Agents cannot push/merge/rebase/switch branches; the platform commits and pushes itself, never with `--force`, and verifies the remote ref.
- Merge pins the PR head SHA and never bypasses branch protection (`blocked` state is a blocker).
- Production deploy/env/schema, DB deletion, security settings, destructive commands can never be set to automatic.
- Local agent only opens repos under `DEVOS_ALLOWED_ROOTS`; machine tokens are stored as SHA-256; one connection per machine.
- Webhooks: HMAC-SHA256 on the raw body, constant-time compare. Rate limits on auth and API.
- Risky commands (rm -rf, reset --hard, dropDatabase, ...) pause the agent and create an approval; no decision within COMMAND_APPROVAL_TIMEOUT_MS (15 min) means refused.
- Docker runner: env passed by name only (values never on the command line), --cap-drop ALL, no-new-privileges, memory/CPU/PID limits, read-only root, no bind mounts or Docker socket, internal network whose only exit is the egress proxy's domain allowlist.
