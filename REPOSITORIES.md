# DevOS repositories

DevOS is developed in one integration workspace, an npm monorepo, and published as three component repositories plus one test repository.

| Repository | Owns | Also contains (vendored copies) |
|---|---|---|
| [Automate_Website-](https://github.com/QadeerBurio/Automate_Website-) | `frontend/`: the Next.js dashboard (11 pages, API client, login, tasks, agents, projects, approvals, reports, GitHub, monitoring, settings) and `deploy/Dockerfile.frontend` | `packages/shared` |
| [Automate_server](https://github.com/QadeerBurio/Automate_server) | `backend/`: API, auth, RBAC, MongoDB models, Redis/BullMQ queue, orchestrator, GitHub integration, encryption, webhooks. Also `deploy/` (compose stack, backend image) and `scripts/` (backup, restore, Atlas tools) | `packages/shared`, `packages/engine`, `deploy/egress-proxy` |
| [DevOS-Agent](https://github.com/QadeerBurio/DevOS-Agent) | `packages/engine`: agent runtime (planning, coding, testing, review), Claude provider, git and worktrees, sandbox runner. `packages/shared`: types, task state machine, policies. `local-agent/`: Windows/Linux agent service. Also `deploy/Dockerfile.runner`, `deploy/egress-proxy` (network filter) and the live sandbox security test | none |
| [devos-integration-test](https://github.com/QadeerBurio/devos-integration-test) | A small calculator that real AI tasks are run against | none |

## How they depend on each other

```
Automate_Website-  --HTTP + Socket.IO-->  Automate_server  <--Socket.IO (machine token)--  DevOS-Agent (local-agent)
                                                |
                                                +-- starts task containers from the devos-runner image (built from DevOS-Agent)
                                                +-- uses @devos/engine and @devos/shared (vendored from DevOS-Agent)
```

- `@devos/shared` defines the API types, task statuses and socket events. All three repositories must carry the **same** version.
- `@devos/engine` runs in two places: inside the backend's cloud worker, and inside the local agent and the runner image.
- Copies that a repository does not own carry a `VENDORED.md` that names the owner. `SOURCE-MANIFEST.json` lists the sha256 of every exported file, so a copy that has drifted is easy to spot.

## Making changes

1. Change the code in the integration workspace (the monorepo), on a branch.
2. Run the full verification: `scripts\verify.ps1 -Runs 3 -Docker`. This covers all components together, including the end-to-end test of the API with a real agent.
3. Export: `node scripts/github/export-repos.mjs`. This regenerates each repository folder while keeping its `.git`.
4. In each changed repository:
   1. run `npm ci && npm run build && npm test`;
   2. run `node scripts/tests/secret-scan.mjs <folder>`;
   3. commit on a feature branch and open a pull request.

   Nothing is ever force-pushed.

The end-to-end test (`tests/e2e.test.ts`) needs the server and the agent together, so it runs only in the integration workspace.
