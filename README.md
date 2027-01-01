# Artificial Aggregator

Live at https://artificialaggregator.com/.

Cloudflare Worker web app for comparing Artificial Analysis model scores against Cost per Task and Time per Task.

- **Hono** handles the web/API routes.
- **Cloudflare D1 (SQLite)** stores hourly runs, normalized model results, and compressed raw HTML chunks.
- **Drizzle** owns the schema/migrations.
- A Cloudflare cron trigger runs the fetch job every hour.

## Setup

```bash
npm install
npm run cf:d1:create
```

Copy the D1 `database_id` from the create command into `wrangler.toml`, then apply migrations:

```bash
npm run db:apply:local
npm run db:apply:remote
```

For manual fetches, set an admin token:

```bash
wrangler secret put ADMIN_TOKEN
```

## Development

```bash
npm run dev
```

Checks (all three run in CI):

```bash
npm run typecheck
npm test
npm run format:check
```

Trigger a local/manual fetch:

```bash
curl -X POST "http://localhost:8787/admin/fetch?token=$ADMIN_TOKEN"
```

## Deploy

```bash
npm run deploy
```

This applies pending D1 migrations to the remote database and then uploads the
Worker, so schema changes ship with the code that needs them. Cloudflare's
GitHub build must therefore use `npm run deploy` as its deploy command rather
than the default `npx wrangler deploy`.

The cron in `wrangler.toml` runs at minute `0` every hour.

## Useful routes

- `/` latest comparison table with mode/cost scoring controls, Cost per Task and Time per Task columns, a log-scale Pareto-axis-vs-quality scatter with a cost/time Pareto frontier staircase, Pareto-frontier filter, tooltips, and 20 persisted UI themes
- `/runs` all fetch executions
- `/runs/:id` one execution
- `/runs/:id/raw` exact raw HTML for that execution (decompressed from D1 chunks)
- `/history` model list with timeline links
- `/models/:modelKey` historic timeline for one model
- `/api/runs`
- `/api/runs/:id/results`
- `/api/winners` historic #1 winner timeline for current scoring query params
- `/api/models/:modelKey/timeline`

Raw HTML is stored as gzip-compressed base64 chunks in D1 so large Artificial Analysis snapshots do not need to fit in a single SQLite row. Only scoreable model rows are normalized because every comparison/history query requires those same fields; duplicate per-model source JSON is not stored. To stay below D1's free-plan limits, scheduled maintenance runs before each fetch, retains raw HTML for the latest 72 runs, incrementally replaces legacy 500+ row snapshots, and keeps a rolling window of roughly 900 normalized runs for scoring/history. Sparse cleanup indexes prevent empty hourly maintenance passes from rescanning that history, and each run records its default winner for an indexed home-page timeline lookup.

Public D1 reads use the Workers Cache API. Run lists and snapshot tables may lag by one minute; winner/model timelines and the history list by up to five minutes (plus the run-list TTL). Cached data is shared across scoring options, HTML/API routes, and themes; rendered pages, raw HTML, admin operations, and maintenance are not cached.

Because the Workers cache is best-effort and local to each Cloudflare data center, D1 also stores durable history projections. Run lists, the default winner timeline, and the finished history list are stored as single compressed rows that stay valid until the next change to a run. Each model timeline is one compressed row plus the samples added since it was written. Custom winner timelines read one compressed scoring snapshot per run, and the history list is rebuilt from compact aggregates for stable 50-run ID buckets. Each projection is populated on first use and then shared across data centers, so cache eviction no longer rescans every model in the full history. A new run adds only its own model rows to its summary bucket, and a pruned run is subtracted without rereading the rest; foreign keys remove projections with their retained runs. Snapshot replacement invalidates its projections. The migrations create empty tables without a full-history backfill, and no additional bindings are required. Run changes made directly in SQL show up after the next hourly run, because only the Worker marks these rows as outdated. Persistence failures fall back to the queried data so a write quota cannot prevent a successful history read.
