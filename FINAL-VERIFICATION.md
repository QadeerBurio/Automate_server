# Autonomous DevOS: Final Verification

Last updated: 2026-12-22 (04:00).

Machine: Windows 11 Pro on this PC, with Docker Desktop 4.103.0 (Engine 29.10.2, Compose v5.8.1) and WSL 2.

Everything below was verified by running it. Logs for each run are in `.devos-data/logs/`.

## 1. Status at a glance

| Area | Status |
|---|---|
| Automated tests | **106 / 106 passing**, 2 consecutive runs (`scripts\verify.ps1 -Runs 2 -Docker`), 0 skipped |
| Type check | Passing in all 6 workspaces (`npm run typecheck`) |
| ESLint | **Blocked upstream**: every `typescript-eslint` / `eslint-config-next` release, canaries included, requires TypeScript < 6.1; the project uses 7.1.2 (§13) |
| Production build | Passing (`npm run build`) |
| Docker images | 4 built: backend, dashboard, runner, egress proxy. No secrets inside (§4) |
| Docker deployment | **Running and healthy**: redis, egress-proxy, llm-broker, backend, frontend. Data survived a full container restart |
| Anthropic API key | Authenticates and `claude-opus-5-5` is available, but **the account has no credit**: every request returns "credit balance is too low" (§13) |
| LLM credential broker | **New, verified live**: the reusable key exists only in `llm-broker`; tasks get a task-scoped, revocable token with spending limits (§13) |
| GitHub App | **Verified on all 4 repositories**: key fingerprint, installation 195820615, one-repository tokens that cannot open PRs (§13) |
| Sandbox security | **25 / 25 live checks** on real task containers (§5) |
| API + dashboard | All 44 checks pass against the Docker stack (§7) |
| Real AI tasks (Claude) | **Verified**: plan, code, test and independent review, then a commit on its own branch (§6) |
| Cancel / pause / resume / retry | Verified live (§6) |
| Restart recovery | **Defect found and fixed**: interrupted tasks were stuck after a PC restart (§9) |
| Backups | Daily at 02:00, verified. **Defect found and fixed**: it was skipped on battery (§8) |
| Restore into isolated DB | Verified: counts, indexes and login hash identical |
| MongoDB Atlas | **Blocked**: Atlas refuses this PC's IP. The migration script is ready but has not been run (§3) |
| Real AI pull request | **Ready, not yet run**: project created with merging forbidden, pre-checks pass. Blocked only by the API credit balance (§13) |
| Codex | Not implemented: the platform has no Codex/OpenAI provider; Claude is the only one |

**Verdict:** ready for daily use on this PC in Docker mode, with local MongoDB. It is **not production-ready**: Atlas, the real AI pull request (API credit) and two-tasks-at-once are still unverified (§12).

## 2. Tests

| Suite | Tests |
|---|---|
| packages/shared | 39 |
| packages/engine | 22 (including "never gives a sandbox host files, the Docker socket or extra privileges") |
| backend | 23 (new: "requeues tasks a reconnecting machine no longer runs") |
| tests/e2e | 4 |
| tests/redis | 5 (real Redis + BullMQ) |
| **Total** | **94 passed, 0 failed, 3 runs in a row** |

## 3. MongoDB Atlas

**Not migrated.** Atlas refuses the TLS connection with `SSL alert number 80`, the response Atlas gives when the caller's IP is not on its access list.
- Last check: 2026-12-22 02:28, with `node scripts/db/atlas-check.mjs --key MONGODB_URI_ATLAS`.
- This PC's public IP has changed since the earlier checks (the current address is given in chat, not stored here).

What is ready:
- **The Atlas connection details** are stored in `backend/.env` as `MONGODB_URI_ATLAS`. They are never printed; every script shows only the host.
- **The live database** is still local: `MONGODB_URI` points at `127.0.0.1:27017/devos`, and the Docker backend reaches it through `host.docker.internal`.
- **`scripts\db\migrate-atlas.ps1`** runs these steps and stops at the first failure:
  1. Runs the Atlas check: connect, authenticate, a write/read/delete probe, and confirm the target is empty.
  2. Stops the writers; the database stays up.
  3. Takes a verified backup, kept as the rollback copy in `backups\pre-atlas-migration\`.
  4. Restores into Atlas. A non-empty target is refused; `--drop` is never used.
  5. Compares document counts and index names for every collection (`scripts/db/compare-db.mjs`).
  6. Switches `MONGODB_URI`, keeping `MONGODB_URI_LOCAL` for rollback.
  7. Starts the platform.
  - Rollback: `scripts\db\migrate-atlas.ps1 -Rollback`.
- **`scripts/db/check-data.mjs`** checks login data and that every stored project secret decrypts. Run it after the migration.

## 4. Docker deployment

The stack is defined in `deploy/docker-compose.prod.yml`. Start it with `scripts\start.ps1 -Mode docker`.

| Service | Network | Published | Limits |
|---|---|---|---|
| redis 7.4 (AOF on) | internal only | none | 256 MB |
| egress-proxy (tinyproxy) | sandbox + egress | none | 64 MB |
| backend (API, orchestrator, worker) | internal + egress | `127.0.0.1:4000` | 1 GB, 1.5 CPU |
| frontend (Next.js standalone) | web | `127.0.0.1:3000` | 384 MB |

All four reported healthy. `netstat` shows nothing listening on public addresses. Memurai keeps `127.0.0.1:6379` for local mode; the container Redis publishes no port, so there is no conflict.

**Restart and persistence:**
- After `docker compose restart`, a key written to Redis was still there (AOF).
- The BullMQ schedules were kept, `/ready` returned 200, and the local agent reconnected.
- After this PC actually restarted, `scripts\start.ps1` launched Docker Desktop, waited for the engine, and brought back the stack, MongoDB and the agent.

**Image check** (paths and names only; no secret values printed):
- No `.env`, key, backup or local-data files in any image. The one exception is `node_modules/bottleneck/.env`, a third-party file containing only `REDIS_HOST`/`REDIS_PORT` defaults.
- A search of `/app` for the real `JWT_SECRET` and `ENCRYPTION_KEY` values found 0 files in every image.
- The images' environment variables are only `PATH`, `NODE_*`, `PORT`, `HOSTNAME` and the workspace path.

**Fixes made here:**
- A duplicate init process in the backend container caused a tini warning, because zombie processes were not being reaped.
- `start.ps1 -Mode docker` now does three things:
  - starts the local MongoDB while the database is local;
  - waits for Docker Desktop, launching it if needed;
  - starts the local agent.
- The last successful mode is saved, so the sign-in task restores it.

## 5. Sandbox security (live, real containers)

Run with `node scripts/tests/sandbox-security-test.mjs`, which is also part of `scripts\verify.ps1 -Docker`. It starts real task containers with exactly the engine's `docker run` arguments.

| Check | Result |
|---|---|
| No bind mounts, no Docker socket, not privileged | PASS |
| Non-root (uid 1001), all capabilities dropped, no-new-privileges | PASS |
| Read-only root and `/app`; only `/tmp` and `/work` writable | PASS |
| No host filesystem mounted | PASS. Docker's own `/etc/hosts`, `hostname` and `resolv.conf` are read-only. A control test confirmed a real host folder would show up as `9p` |
| Backend secrets (Mongo, JWT, encryption, GitHub, Redis) not in the environment | PASS |
| Memory, CPU and PID limits enforced | PASS (512 MB, 1 CPU, 128 PIDs); a 300-process flood stopped below 128 |
| Memory exhaustion | Container killed (exit 137); the host was unaffected |
| Direct internet | Blocked (`ENETUNREACH`) |
| Host services (`host.docker.internal:27017`), backend, Redis | Unreachable |
| Through the proxy: api.anthropic.com, github.com | Allowed |
| Through the proxy: example.com, the cloud metadata address 169.254.169.254 | **Blocked** (`403 Filtered`) |
| Two tasks at once | Neither could see the other's `/work` |
| Cleanup | No containers and no volumes left afterwards |

The Docker socket is mounted only into the backend, which is the trusted orchestrator. Task containers never get it.

## 6. Real AI tasks (Claude Code, local agent)

Run with `scripts/tests/ai-task-test.mjs` on the Demo project.

| Scenario | Result |
|---|---|
| **End to end: "Add power function"** | **COMPLETED**: planning, then coding, then tests, then an independent review (verdict **pass**). The reviewer ran `npm test` itself: 9/9. Then **one commit, `eba9958`**, on `devos/add-power-function-7412fa4e` (math.js +11, math.test.js +36). `main` unchanged at `55d6aab`. The report was generated |
| Usage limit | Claude's 5-hour limit stopped the review 3 times. Each time the task ended **NEEDS_ATTENTION** with the reset time, never a false success, and a retry finished the job |
| **Cancel** during planning | CANCELLED within about 8 s. The Claude session stopped, no session was left "running", and the worktree and empty branch were removed (agent log: "workspace and empty branch … removed") |
| **Pause / resume** | Paused while running, with no session left open. Resume requeued it, and it ran planning and coding again. It then stopped at the usage limit, so a full completion after resume is **not yet shown** |
| **Retry** of a failed task | Ran again (retryCount 1, new activity), and was refused again for being outside the allowed folders, as it should be |
| **Two tasks at once** | **Not yet run**: the Claude usage limit ran out first |
| Restart recovery | See §9 |

Remaining: `node scripts/tests/ai-task-test.mjs parallel`, plus a retry of "Add absolute value function". Both need the Claude limit to reset; the next reset is 6:10 am Karachi time.

## 7. API and dashboard

Run `node scripts/tests/smoke-api.mjs` against the Docker stack. It passed all 44 checks:
- **Health:** `/health` and `/ready`.
- **Login:** wrong password rejected, missing token rejected, admin login works, `/auth/me` has no password hash.
- **Endpoints:** all 14 list endpoints return JSON with no secret fields.
- **Detail endpoints:** project, task, activity and report.
- **GitHub endpoints:** return a clear 400 "no GitHub repository", not an error.
- **Bad ids:** an unknown id returns 404 and a malformed id returns a client error.
- **Dashboard:** all 11 pages respond (`/`, `/login`, `/dashboard`, `/tasks`, `/projects`, `/agents`, `/approvals`, `/reports`, `/github`, `/monitoring`, `/settings`).

**Encrypted settings:**
- A test secret was saved through the Docker backend.
- It decrypts with the local-mode `ENCRYPTION_KEY`, so both modes share the key.
- The secret is in the project "Encryption check" (`DEVOS_TEST_SECRET`, not a real secret). You can delete it.

## 8. Backups and recovery

| Check | Result |
|---|---|
| Daily task "DevOS Daily Backup", 02:00 | Did **not** run on 22 Dec: the laptop was on battery and Windows' default skips tasks on battery. **Fixed** (allowed on battery, wakes the PC) in the live task and in `backup.ps1 -Register`. Run straight away: database backup of 355 documents in 10 collections verified, configuration encrypted and test-decrypted |
| Restore into an isolated database | `devos_restore_test`: 10 collections, 169 documents, 26 indexes; admin password hash identical. The test database was then dropped |
| Retention | Newest 14 database and 14 configuration backups; nothing was deleted (4 database and 3 configuration backups exist) |
| Keys | `ENCRYPTION_KEY` is not in the backups. Configuration backups are encrypted to your Windows account (DPAPI) |

## 9. Restart recovery (defect found and fixed)

This PC actually restarted during a running task. After that, "Add power function" stayed **RUNNING** with 2 open agent sessions and nothing working on it.

**Cause:** tasks were requeued only by an in-memory timer that starts when an agent disconnects. When the backend restarts, that timer is lost.

**Fix:**
- `reconcileMachineTasks` (in `backend/src/orchestrator/coordinator.ts`, called from `websocket/index.ts`): when an agent connects, any active task the database gives that machine but the agent isn't running is requeued, and its open sessions are closed.
- The disconnect path closes open sessions too.
- A regression test was added.

**Verified live:** after the rebuilt backend started, its log showed "requeued tasks the machine is no longer running". The task ran again and finished with commit `eba9958`.

The sign-in task ("DevOS Start") ran after the restart and the platform came back. Its last result was `0xC000013A`, which means it was ended by the shutdown. A clean sign-in with the new Docker-aware `start.ps1` has **not** been observed yet.

`start.ps1` doesn't start duplicate copies: running it again reports "already running", and ports are checked before anything starts.

## 10. Changes made in this session

| File | Change |
|---|---|
| `backend/src/orchestrator/coordinator.ts`, `backend/src/websocket/index.ts` | Restart recovery (§9) |
| `backend/src/backend.test.ts` | Regression test |
| `deploy/docker-compose.prod.yml` | Removed the duplicate init (tini is already PID 1) |
| `scripts/start.ps1` | Docker mode starts local MongoDB and the agent, waits for Docker Desktop, and remembers the mode |
| `scripts/stop.ps1` | `-KeepDatabase` option; Docker mode also stops the agent |
| `scripts/status.ps1` | Shows the saved mode; Docker-owned ports shown as INFO; health column fixed |
| `scripts/backup.ps1` | The scheduled task runs on battery and wakes the PC |
| `scripts/db/restore.mjs` | `RESTORE_URI` environment variable, so credentials stay off the command line |
| `scripts/verify.ps1` | Fixed a variable clash that silently skipped the Docker checks; added the smoke test and sandbox test; logs in UTF-8 |
| New scripts | `make-env-prod.mjs`, `migrate-atlas.ps1`, `compare-db.mjs`, `check-data.mjs`, `smoke-api.mjs`, `sandbox-security-test.mjs`, `ai-task-test.mjs` |
| `deploy/.env.prod` (new, git-ignored) | Generated from `backend/.env`, with the same JWT and encryption keys |

**Data:**
- Nothing was deleted or overwritten.
- Added:
  - 4 test tasks (power, modulo, absolute value, and a retry of the boundary check);
  - 1 test project ("Encryption check").
- The restore test database was created and dropped.
- Docker: only DevOS images, networks and volumes were created; nothing else was touched.
- Git: nothing committed or pushed. In the Demo repo, `main` is unchanged and the work is on `devos/*` branches.

## 11. Start and stop

From `E:\Development\Automate System`:

```
powershell -ExecutionPolicy Bypass -File scripts\start.ps1               # last used mode (now: docker)
powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -Mode local   # without Docker
powershell -ExecutionPolicy Bypass -File scripts\stop.ps1 -Mode all      # stop everything
powershell -ExecutionPolicy Bypass -File scripts\status.ps1              # read-only status
powershell -ExecutionPolicy Bypass -File scripts\verify.ps1 -Runs 3 -Docker   # full verification
powershell -ExecutionPolicy Bypass -File scripts\backup.ps1              # backup now
```

**Services:**
- Dashboard: http://localhost:3000
- API: http://localhost:4000
- Login details: `.devos-data/admin-login.txt`

After you sign in, the "DevOS Start" task starts the platform by itself.

## 12. Remaining limitations

1. **Atlas:** add this PC's current public IP in Atlas, under Network Access. Then run `scripts\db\migrate-atlas.ps1` and `node scripts/db/check-data.mjs`.
2. **Real AI pull request:** the GitHub App, the project and the broker are verified, but the Anthropic account has no credit, so the task cannot start. Add credits (platform.claude.com, Plans & Billing), then run `node scripts/tests/ai-pr-test.mjs`.
3. **AI scenarios still to run:** two tasks at once, and a full completion after pause/resume. Both are blocked only by the Claude usage limit.
4. **Lint:** ESLint cannot be added yet without forcing incompatible versions (§13). The strict TypeScript check is the lint step until `typescript-eslint` supports TypeScript 7.
9. **Subscription mode** (`CLAUDE_CODE_OAUTH_TOKEN`) has no broker: that token is visible inside the sandbox. Use API key mode for untrusted repositories.
10. **Codex:** not implemented.
5. **Production Redis:** Memurai Developer edition is for development only. The Docker stack uses its own Redis 7.4, so Docker mode doesn't depend on Memurai.
6. **Single backend instance:** the in-flight guard works within one process.
7. **No TLS reverse proxy:** everything is bound to 127.0.0.1, which is fine on this PC but not for remote access.
8. **Docker Desktop's own auto-start** is off. `start.ps1` launches it at sign-in instead; this is not yet observed after a clean sign-in (§9).

## 13. Session 2026-12-22 (04:00): GitHub App, Anthropic API, credential broker

**GitHub App** (`node scripts/github/github-app-check.mjs --repo QadeerBurio/<repo>`), all four repositories:

| Check | Result |
|---|---|
| RSA 2048 key, fingerprint `SHA256:Dp5mVilq...` matches GitHub | PASS |
| App JWT accepted (automateapp, App ID 6334106) | PASS |
| Permissions: metadata read, contents write, pull requests write | PASS |
| Installed on devos-integration-test, DevOS-Agent, Automate_server, Automate_Website- | PASS (installation 195820615) |
| Token narrowed to one repository, contents write only | PASS on each |
| That token cannot open a pull request (probe gets 403; no PR is created) | PASS on each |

The key is mounted read-only into the backend only (`/run/devos-secrets`), never into an image or a task container.
The backend now mints a one-repository installation token per cloud task. Pull requests are opened by the backend, not by the task.

**Anthropic API key**: present in `deploy/.env.prod` (106 characters, never printed). `GET /v1/models/claude-opus-5-5` returns 200. A request with `max_tokens` 16 returns 400: *"Your credit balance is too low to access the Anthropic API."*

**LLM credential broker** (new: `backend/src/broker/`, service `llm-broker`):

- Only `llm-broker` receives `ANTHROPIC_API_KEY`. The backend's copy is blanked in compose (verified: backend `no`, broker `yes`).
- Each cloud task gets a random token (`dvt_...`). Redis stores only its SHA-256 hash, with a TTL. The token is revoked when the task ends.
- It is passed with `docker run -e NAME` and the value is held in the CLI's environment, so it never appears on a command line.
- Limits: `LLM_TASK_BUDGET_USD` (default 5; a project's `maxBudgetUsd` overrides it) and `LLM_DAILY_BUDGET_USD` (default 20). There is also an optional `LLM_ALLOWED_MODELS`. Unknown models are priced at the highest rate.
- Usage is recorded per task (requests, input, output and cache tokens, cost) and saved on the task as `llmUsage`.
- Only `POST /v1/messages`, `/v1/messages/count_tokens` and `GET /v1/models` pass. Everything else gets 403.

Live probes from a container on the sandbox network:

| Probe | Result |
|---|---|
| No token / fake token | 401 |
| Valid task token, `POST /v1/messages` | Reached Anthropic with the real key: 400, credit too low |
| `GET /v1/models/claude-opus-5-5` | 200 |
| `POST /v1/files` | 403, refused by the broker |
| Task token sent directly to api.anthropic.com through the egress proxy | 401 (it is not an Anthropic key) |

**Provider errors**: credit too low, invalid credentials, DevOS spending limits and an unreachable API now set the task to NEEDS_ATTENTION with a clear message. Usage and rate limits did this already. Nothing is retried automatically, so there are no retry loops.

**Defect fixed**: a project update with a partial `agentPermissions` object was rejected, because zod 4's `z.record` with enum keys requires every key. It now uses `z.partialRecord`, with a regression test.

**ESLint**, checked on npm today:

| Package | Latest | Canary | Supported TypeScript |
|---|---|---|---|
| `typescript-eslint` | 8.77.0 | 8.76.1-alpha.26 | below 6.1.0 |
| `eslint-config-next` | 16.5.3 | 16.6.0-canary.28 | below 6.1.0 |

Installing them would force an unsupported peer and may break silently. Not done.

**New tests (+12, total 106)**: broker (6), sandbox broker-mode arguments (1), provider error classification (1), partial agentPermissions (1), GitHub key loading (3).

**Images**: no API key in the layer history or the image environment of backend, runner, frontend or egress-proxy.
**Secret scan**: 108 source files clean.

## 14. Layout, repositories, storage (2026-12-22, 04:15)

**Layout** (map: `docs/STRUCTURE.md`):
- The daily commands stay in `scripts/` (start, stop, status, verify, setup, backup), so the scheduled tasks are unchanged.
- Everything else is grouped by purpose: `scripts/db`, `scripts/tests`, `scripts/github`, `scripts/config`.
- `DEVELOPMENT.md` is now `docs/DEVELOPMENT.md`.
- Scratch files from earlier sessions moved to `.devos-data/archive/`. Nothing was deleted.
- After the move: every script passes a syntax check, a real backup ran (466 documents, verified; configuration encrypted and test-decrypted), and `verify.ps1 -Docker` passed.
- Defect found and fixed: the server repository's `backup.ps1` needs `devos-common.ps1`, which was never exported.

**Repositories**: changes are on branch `feature/llm-broker-github-app`, with pull requests opened through the GitHub App. **None are merged; main is unchanged.**

| Repository | main | Feature branch | Pull request | Clean `npm ci` tests |
|---|---|---|---|---|
| Automate_server | 689d6e8 | 857f3c0 | https://github.com/QadeerBurio/Automate_server/pull/1 | 102/102 |
| DevOS-Agent | d7320b6 | 881140f | https://github.com/QadeerBurio/DevOS-Agent/pull/1 | 64/64 |
| Automate_Website- | 775bfb2 | d636893 | https://github.com/QadeerBurio/Automate_Website-/pull/1 | 39/39 |
| devos-integration-test | 9fc0e95 | none | none (the AI task PR is blocked by API credit) | none |

The secret scan of all three exports covered 200 files and found nothing. Lockfiles are identical to main after pruning.

**C: drive**: approved Gradle cleanup only. Removed the daemon logs, the build cache, and 7 Gradle versions with empty caches (4.10.1, 7.5.1, 8.0.2, 8.5, 8.8, 8.11.1, 8.13). Kept 8.14.3, 9.3.1, 9.8.1 and the dependency cache. No Gradle process was running. Free space went from 7.92 to **9.82 GB**. Moving `GRADLE_USER_HOME` to E: is possible (set the user variable, then move the folder), but you chose not to.

**Still open:**
1. Anthropic credit, for the real AI pull request.
2. The Atlas IP access list: still refused from this PC's current IP.
3. The subscription limit resets at about 06:10, then "Add absolute value function" (pause/resume) and the two-task concurrency test run.
4. ESLint, blocked upstream.
5. Codex, not implemented.
