# Bugbot review rules

Flag the change. Ignore formatting. Do not flag an existing call site unless the diff adds another one.

Project `.mdc` rules do not apply to Bugbot. This file does.

- A new `/entity/auth/login`, `new SessionPool(`, SOAP `<Login` request, or OData Basic-Auth. Those already live in `src/acumatica/client.ts`, `src/acumatica/session-pool.ts`, and `src/acumatica/soap-client.ts`. Tests may construct `SessionPool`.
- `convergeIdleToMaxSize` enabled on more than one pool that shares a Redis prefix, or on a pool that does not have the largest `maxSize` for that prefix.
- A session-pool change that drops the login lockout backoff or the Redis-not-ready degraded path and does not test that path.
- A unit test that calls a live host, or a fixture that adds a customer name, tenant host, staff address, portal id, or internal hostname. Synthetic data only.
- A hand-edit of `CHANGELOG.md`, the `package.json` version, or publish config. release-please and `.github/workflows/publish.yml` own releases. Renovate `automerge` turned on.
- A committed secret, token, or `.env` value. Environment variable names are fine.
- An edit under `.github/workflows/` that does not name the person who approved it.
