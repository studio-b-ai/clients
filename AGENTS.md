# @studio-b-ai/clients (public)

Public npm package `@studio-b-ai/clients`, published with provenance. ESM only, Node 22+. Typed clients for Acumatica (direct client, session pool, SOAP, optional gateway), HubSpot, Railway, GitHub, Slack, Zoom, Microsoft 365, GoDaddy, and LinkedIn, plus shared config, encryption, and the outcome envelope.

This repository is public. Do not add business facts, hostnames, customer names, internal ids, incident write-ups, or secrets to code, tests, fixtures, pull requests, issues, or these instructions. Use synthetic data only.

## Checks

`.github/workflows/ci.yml` on Node 22 runs:

- `npm ci --no-audit --no-fund`
- `npx tsc --noEmit`
- `npm run build`
- `npm test` (unit tests; excludes `*.integration.test.ts`)
- `npm run test:integration` with Redis 7 (`REDIS_URL`)

`.cursor/environment.json` runs the install, typecheck, build, and unit test. It does not start Redis or `npm run dev`.

## Safety

- Open a pull request. Do not push to `main` or `master`, force-push, merge, dispatch a workflow, or run `npm publish`.
- Do not add the labels `box`, `hold`, `bugsquasher`, `bugsquasher-queued`, `autorelease: pending`, or `autorelease: tagged`. A person applies those.
- No live calls from tests or from an agent shell. Recorded fixtures only.
- The Acumatica REST login, session pool, SOAP login, and OData Basic-Auth already live under `src/acumatica/`. Do not add another call site. `createAcumaticaClient()` uses `ACUMATICA_GATEWAY_URL` and `ACUMATICA_GATEWAY_TOKEN` only when the gateway URL is set; otherwise it uses the direct client.
- A session-pool change needs tests for the lockout/backoff path and the Redis-not-ready path. A pool bug can lock the API user.
- `convergeIdleToMaxSize` stays off except on at most one pool that shares a Redis prefix, and that pool must have the largest `maxSize`.
- Releases are release-please plus `.github/workflows/publish.yml`. Do not hand-edit `CHANGELOG.md`, the version, or publish config. Renovate `automerge` is false.
- Do not edit `.github/workflows/**` unless the pull request names the person who approved it.
- When a task needs a model choice, name a tier. Do not hardcode a vendor model name. The tier map is the owner's `models.md`, which is not in this repository.
- A repeated mistake becomes a test, not a longer instruction.

## Layout

Each client lives in `src/<service>/`. `src/acumatica/` is the session pool and both Acumatica APIs. `src/shared/` is config and encryption. `src/outcome-envelope/` is the result envelope. `src/**/recipes.ts` holds the higher-level helpers.
