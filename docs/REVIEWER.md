# Reviewer quickstart

Digital-E is a **personal full-stack portfolio project**. Start with the evidence below; the local demo uses disposable synthetic data.

## Review in five minutes

1. Read the [architecture decisions](./ARCHITECTURE.md#runtime-and-deployment): client and API deploy independently; MySQL is the primary runtime store, while Prisma covers selected models and forward migrations; Firebase identity is verified by the API and paired with cookie sessions, CSRF, and authorization guards.
2. Follow the [local guest checkout demo](./DEMO.md#follow-the-customer-journey). It writes one synthetic COD order to a disposable local database. Keep the order ID and guest token private.
3. Review the [observed browser and API evidence](./DEMO.md#observed-browser-proof) and [bounded k6/trace evidence](./DEMO.md#connect-the-engineering-evidence). These are dated local observations, not production guarantees or capacity claims.
4. Check the [CI workflow](https://github.com/memories-quy-2002/digital-e-shop/actions/workflows/ci.yml), [security workflow](https://github.com/memories-quy-2002/digital-e-shop/actions/workflows/security.yml), and [testing guide](./TESTING.md).

## Local demo and production are separate evidence

| Local demo | Production site |
| --- | --- |
| Uses a seeded disposable MySQL database and synthetic customer details. The documented guest COD journey and trace snapshot were observed locally on 2026-09-24. | The public site is at [digital-e.vercel.app](https://digital-e.vercel.app). The README records that the catalog showed “Unable to load products” during screenshot collection; local catalog, checkout, admin, and seed data do not establish production behavior. |
| Local screenshots are sanitized; demo order identifiers and guest tokens are sensitive. | Do not submit demo orders or treat screenshots of local data as production evidence. |

## Evidence status

- **Documented observations:** one local guest COD order and protected lookup; mobile route width checks; Playwright reported no page errors; a separate low-load k6 smoke run reported 242/242 checks, 0% failed requests, and 11.5 ms p95; a separate health/catalog trace capture correlated request-log trace IDs with exported traces.
- **Scope limits:** the k6 smoke run is not a capacity benchmark or SLO claim. The trace capture covered health/catalog, not the checkout request. See [DEMO.md](./DEMO.md) for dates, setup, and qualifications.
- **Pending evidence:** `TBD — add a dated, isolated benchmark result after an authorized run`; `TBD — add current QA/browser results and CI run links when available`. No new benchmark or QA result is asserted here.

## Portfolio wording

Use these as draft bullets under **Personal project — Digital-E Shop**, separate from commercial employment history:

- Built a full-stack commerce portfolio project with React, TypeScript, NestJS, and MySQL, organized as independently deployed client and API packages.
- Documented a local guest checkout flow with server-validated COD and token-protected order lookup.
- Added project-level CI, automated test coverage, and opt-in OpenTelemetry instrumentation; recorded the scope and limits of observed evidence.

Confirm individual contribution scope before using these bullets; repository presence alone does not establish that every feature was personally authored.
