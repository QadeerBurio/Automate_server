# Autonomous DevOS: Final Verification

Last updated: 2026-12-22.

Machine: Windows 11 Pro on this PC, with Docker Desktop 4.103.0 (Engine 29.10.2, Compose v5.8.1) and WSL 2.

Everything below was verified by running it. Logs for each run are in `.devos-data/logs/`.

## 1. Status at a glance

| Area | Status |
|---|---|
| Automated tests | **94 / 94 passing**, 3 consecutive runs (`scripts\verify.ps1 -Runs 3`) |
| Type check (lint) | Passing in all 6 workspaces (`npm run typecheck`). No ESLint is configured; see §12 |
| Production build | Passing (`npm run build`) |
| Docker images | 4 built: backend, dashboard, runner, egress proxy. No secrets inside (§4) |
| Docker deployment | **Running and healthy**: redis, egress-proxy, backend, frontend. Data survived a full container restart |
| Sandbox security | **25 / 25 live checks** on real task containers (§5) |
| API + dashboard | All 44 checks pass against the Docker stack (§7) |
| Real AI tasks (Claude) | **Verified**: plan, code, test and independent review, then a commit on its own branch (§6) |
| Cancel / pause / resume / retry | Verified live (§6) |
| Restart recovery | **Defect found and fixed**: interrupted tasks were stuck after a PC restart (§9) |
| Backups | Daily at 02:00, verified. **Defect found and fixed**: it was skipped on battery (§8) |
| Restore into isolated DB | Verified: counts, indexes and login hash identical |
| MongoDB Atlas | **Blocked**: Atlas refuses this PC's IP. The migration script is ready but has not been run (§3) |
| GitHub | Skipped, as you chose |

**Verdict:** ready for daily use on this PC in Docker mode, with local MongoDB. It is **not production-ready**: Atlas, GitHub and a full cloud task in a container are still unverified (§12).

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
- Last check: 2026-12-22 02:28, with `node scripts/atlas-check.mjs --key MONGODB_URI_ATLAS`.
- This PC's public IP has changed since the earlier checks (the current address is given in chat, not stored here).

What is ready:
- **The Atlas connection details** are stored in `backend/.env` as `MONGODB_URI_ATLAS`. They are never printed; every script shows only the host.
- **The live database** is still local: `MONGODB_URI` points at `127.0.0.1:27017/devos`, and the Docker backend reaches it through `host.docker.internal`.
- **`scripts\migrate-atlas.ps1`** runs these steps and stops at the first failure:
  1. Runs the Atlas check: connect, authenticate, a write/read/delete probe, and confirm the target is empty.
  2. Stops the writers; the database stays up.
  3. Takes a verified backup, kept as the rollback copy in `backups\pre-atlas-migration\`.
  4. Restores into Atlas. A non-empty target is refused; `--drop` is never used.
  5. Compares document counts and index names for every collection (`scripts/compare-db.mjs`).
  6. Switches `MONGODB_URI`, keeping `MONGODB_URI_LOCAL` for rollback.
  7. Starts the platform.
  - Rollback: `scripts\migrate-atlas.ps1 -Rollback`.
- **`scripts/check-data.mjs`** checks login data and that every stored project secret decrypts. Run it after the migration.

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

Run with `node scripts/sandbox-security-test.mjs`, which is also part of `scripts\verify.ps1 -Docker`. It starts real task containers with exactly the engine's `docker run` arguments.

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

Run with `scripts/ai-task-test.mjs` on the Demo project.

| Scenario | Result |
|---|---|
| **End to end: "Add power function"** | **COMPLETED**: planning, then coding, then tests, then an independent review (verdict **pass**). The reviewer ran `npm test` itself: 9/9. Then **one commit, `eba9958`**, on `devos/add-power-function-7412fa4e` (math.js +11, math.test.js +36). `main` unchanged at `55d6aab`. The report was generated |
| Usage limit | Claude's 5-hour limit stopped the review 3 times. Each time the task ended **NEEDS_ATTENTION** with the reset time, never a false success, and a retry finished the job |
| **Cancel** during planning | CANCELLED within about 8 s. The Claude session stopped, no session was left "running", and the worktree and empty branch were removed (agent log: "workspace and empty branch … removed") |
| **Pause / resume** | Paused while running, with no session left open. Resume requeued it, and it ran planning and coding again. It then stopped at the usage limit, so a full completion after resume is **not yet shown** |
| **Retry** of a failed task | Ran again (retryCount 1, new activity), and was refused again for being outside the allowed folders, as it should be |
| **Two tasks at once** | **Not yet run**: the Claude usage limit ran out first |
| Restart recovery | See §9 |

Remaining: `node scripts/ai-task-test.mjs parallel`, plus a retry of "Add absolute value function". Both need the Claude limit to reset; the next reset is 6:10 am Karachi time.

## 7. API and dashboard

Run `node scripts/smoke-api.mjs` against the Docker stack. It passed all 44 checks:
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
| `scripts/restore.mjs` | `RESTORE_URI` environment variable, so credentials stay off the command line |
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

1. **Atlas:** add this PC's current public IP in Atlas, under Network Access. Then run `scripts\migrate-atlas.ps1` and `node scripts/check-data.mjs`.
2. **GitHub:** skipped. Pushes, pull requests, CI and merges have not been run against GitHub. Cloud tasks need a GitHub repository, so **a full cloud task inside a container has not run**. The sandbox itself is verified (§5), and so is the orphan-container cleanup at startup, though only as code.
3. **AI scenarios still to run:** two tasks at once, and a full completion after pause/resume. Both are blocked only by the Claude usage limit.
4. **Lint:** no ESLint configuration exists. The strict TypeScript check is the lint step, and adding ESLint would need new packages.
5. **Production Redis:** Memurai Developer edition is for development only. The Docker stack uses its own Redis 7.4, so Docker mode doesn't depend on Memurai.
6. **Single backend instance:** the in-flight guard works within one process.
7. **No TLS reverse proxy:** everything is bound to 127.0.0.1, which is fine on this PC but not for remote access.
8. **Docker Desktop's own auto-start** is off. `start.ps1` launches it at sign-in instead; this is not yet observed after a clean sign-in (§9).
