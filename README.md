# Automate_server: DevOS API, orchestrator and deployment

The DevOS backend: Express 5 and TypeScript, with MongoDB through Mongoose and Redis through BullMQ.

- **Auth:** JWT login with role-based access (admin, developer, viewer).
- **Data:** MongoDB models for projects, tasks, agent executions, approvals, reports, activity and machines. Project secrets are encrypted with AES-256-GCM.
- **Orchestration:**
  - a scheduler, and a task state machine with retry, pause, cancel and recovery;
  - local agents connect over Socket.IO with machine tokens;
  - cloud tasks run in isolated Docker containers.
- **GitHub:** App or fine-grained token. Branch push, pull requests, CI status, webhooks verified with HMAC, and merge gating.
- **Operations:** `/health`, `/ready`, `/metrics` (Prometheus), and optional Sentry and OpenTelemetry.

## Run (development)

```
npm ci
cp backend/.env.example backend/.env     # fill in; never commit
npm run dev                              # API on :4000 (needs MongoDB and Redis)
npm test                                 # backend tests (in-memory MongoDB) + Redis queue tests
```

## Deployment (Docker)

`deploy/docker-compose.prod.yml` runs five services:
- **redis:** internal network only.
- **egress-proxy:** the domain allowlist for task containers.
- **llm-broker:** the only holder of `ANTHROPIC_API_KEY`. Task containers call Claude through it with a task-scoped token that is revoked when the task ends. It enforces `LLM_TASK_BUDGET_USD` and `LLM_DAILY_BUDGET_USD`, and records token usage per task. Same image as the backend (`node dist/broker/main.js`).
- **backend:** published on 127.0.0.1:4000.
- **frontend:** published on 127.0.0.1:3000.

The database is MongoDB Atlas, given in `MONGODB_URI`. The frontend image is built from [Automate_Website-](https://github.com/QadeerBurio/Automate_Website-), and the task runner image from [DevOS-Agent](https://github.com/QadeerBurio/DevOS-Agent). Clone all three side by side.

```
cp deploy/.env.prod.example deploy/.env.prod                 # fill in; never commit
docker build -f deploy/Dockerfile.runner -t devos-runner:latest ../DevOS-Agent
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d --build
```

## Scripts

| Script | Purpose |
|---|---|
| `scripts/db/backup.mjs`, `backup.ps1` | Verified database backup; configuration backup encrypted with DPAPI; daily schedule |
| `scripts/db/restore.mjs` | Restore. Refuses a non-empty target unless `--drop` is given |
| `scripts/db/atlas-check.mjs`, `migrate-atlas.ps1`, `compare-db.mjs`, `check-data.mjs` | Atlas connectivity check, then a verified migration with rollback |
| `scripts/tests/smoke-api.mjs` | Read-only API smoke test |
| `scripts/github/github-app-check.mjs` | GitHub App key fingerprint, installation, one-repository token scope |
| `scripts/tests/ai-pr-test.mjs` | Real AI task, then a real pull request on devos-integration-test, with merging forbidden; checks that main is unchanged |

The Windows start, stop, status and verify scripts live in the integration workspace, which runs all components together.

`packages/shared`, `packages/engine` and `deploy/egress-proxy` are vendored copies owned by [DevOS-Agent](https://github.com/QadeerBurio/DevOS-Agent). See `REPOSITORIES.md`.

`FINAL-VERIFICATION.md` records what has been verified, and what has not.
