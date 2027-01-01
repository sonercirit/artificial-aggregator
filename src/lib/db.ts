/**
 * All D1 access. Queries use raw SQL on purpose: Drizzle owns the schema and
 * migrations (src/db/schema.ts), while the Worker keeps its hot path free of
 * query-builder overhead.
 */

import type { ParsedModelResult } from "./aa";
import { isScoreable, PARSER_VERSION } from "./aa";
import type { Bindings } from "../types";
import { cachedRead } from "./cache";
import { gunzipBase64ChunksToString, gzipStringToBase64Chunks } from "./storage";

export type FetchRunStatus = "running" | "success" | "error" | "skipped";

/** Row shape of fetch_runs; field names mirror the SQL columns. */
export type FetchRun = {
  id: number;
  source_url: string;
  status: FetchRunStatus;
  started_at: string;
  completed_at: string | null;
  duration_ms: number | null;
  http_status: number | null;
  html_bytes: number | null;
  html_sha256: string | null;
  html_gzip_bytes: number | null;
  raw_html_encoding: string;
  parser_version: string;
  model_count: number;
  result_count: number;
  default_winner_model_key: string | null;
  error: string | null;
};

/** Row shape of model_results; field names mirror the SQL columns. */
export type ModelResultRow = {
  id: number;
  run_id: number;
  model_key: string;
  source_id: string | null;
  slug: string | null;
  name: string;
  short_name: string | null;
  creator_name: string | null;
  creator_slug: string | null;
  release_date: string | null;
  knowledge_cutoff_date: string | null;
  total_cost: number | null;
  input_cost: number | null;
  output_cost: number | null;
  reasoning_cost: number | null;
  answer_cost: number | null;
  cost_per_task: number | null;
  input_cost_per_task: number | null;
  output_cost_per_task: number | null;
  reasoning_cost_per_task: number | null;
  answer_cost_per_task: number | null;
  time_per_task: number | null;
  intelligence: number | null;
  agentic: number | null;
  mmmu: number | null;
  price_input_1m: number | null;
  price_output_1m: number | null;
  active_params: number | null;
  is_open_weights: number | null;
  is_reasoning: number | null;
  raw_result_json: string;
  created_at: string;
};

export type TimelineResult = ParsedModelResult & {
  runId: number;
  runStartedAt: string;
  runCompletedAt: string | null;
};

export type ModelSummary = {
  model_key: string;
  name: string;
  samples: number;
  latest_at: string | null;
};

export type TimelineRun = {
  id: number;
  started_at: string;
  completed_at: string | null;
};

/** SQL mirror of isScoreable() in aa.ts; expects model_results aliased as mr. */
const SCOREABLE_SQL = `COALESCE(mr.cost_per_task, mr.total_cost) > 0
           AND mr.intelligence IS NOT NULL`;

/** Explicit inverse of SCOREABLE_SQL (NOT would not match SQL NULL values). */
const UNSCOREABLE_SQL = `(COALESCE(mr.cost_per_task, mr.total_cost) IS NULL
           OR COALESCE(mr.cost_per_task, mr.total_cost) <= 0
           OR mr.intelligence IS NULL)`;

const DEFAULT_KEEP_RUNS = 900;
const DEFAULT_KEEP_RAW_RUNS = 72;
const DEFAULT_KEEP_RAW_RESULT_RUNS = 72;
/** Caps cleanup work so maintenance remains within D1's daily write allowance. */
const DEFAULT_MODEL_MAINTENANCE_ROWS = 600;
const DEFAULT_DELETE_RUNS_PER_PASS = 1;

/** read_snapshots row whose revision counts every change to fetch_runs. */
const RUNS_REVISION_KEY = "fetch-runs";
/** New samples a model collects (one per hour) before its timeline snapshot is rewritten. */
const TIMELINE_SNAPSHOT_ROWS = 24;

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

export async function createFetchRun(
  env: Bindings,
  sourceUrl: string,
  startedAt?: string,
): Promise<number> {
  const result = await mutateRuns(
    env,
    startedAt
      ? env.DB.prepare(
          `INSERT INTO fetch_runs (source_url, status, parser_version, started_at)
           VALUES (?, 'running', ?, ?)`,
        ).bind(sourceUrl, PARSER_VERSION, startedAt)
      : env.DB.prepare(
          `INSERT INTO fetch_runs (source_url, status, parser_version)
           VALUES (?, 'running', ?)`,
        ).bind(sourceUrl, PARSER_VERSION),
  );

  const id = Number(result.meta.last_row_id);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error("D1 did not return a fetch run id");
  }
  return id;
}

export type RunProgressInput = {
  httpStatus?: number | null;
  htmlBytes?: number | null;
  htmlSha256?: string | null;
  htmlGzipBytes?: number | null;
  modelCount?: number | null;
  resultCount?: number | null;
};

/** Records whatever is known so far; null/omitted fields keep their stored value. */
export async function updateFetchRunProgress(
  env: Bindings,
  runId: number,
  input: RunProgressInput,
): Promise<void> {
  await mutateRuns(
    env,
    env.DB.prepare(
      `UPDATE fetch_runs
       SET http_status = COALESCE(?, http_status),
           html_bytes = COALESCE(?, html_bytes),
           html_sha256 = COALESCE(?, html_sha256),
           html_gzip_bytes = COALESCE(?, html_gzip_bytes),
           model_count = COALESCE(?, model_count),
           result_count = COALESCE(?, result_count)
       WHERE id = ?`,
    ).bind(
      input.httpStatus ?? null,
      input.htmlBytes ?? null,
      input.htmlSha256 ?? null,
      input.htmlGzipBytes ?? null,
      input.modelCount ?? null,
      input.resultCount ?? null,
      runId,
    ),
  );
}

export type CompleteRunInput = {
  durationMs: number;
  httpStatus: number | null;
  htmlBytes: number | null;
  htmlSha256: string | null;
  htmlGzipBytes: number | null;
  modelCount: number;
  resultCount: number;
  completedAt?: string;
};

export async function completeFetchRun(
  env: Bindings,
  runId: number,
  input: CompleteRunInput,
): Promise<void> {
  await mutateRuns(
    env,
    env.DB.prepare(
      `UPDATE fetch_runs
       SET status = 'success',
           completed_at = ?,
           duration_ms = ?,
           http_status = ?,
           html_bytes = ?,
           html_sha256 = ?,
           html_gzip_bytes = ?,
           model_count = ?,
           result_count = ?,
           default_winner_model_key = (
             SELECT mr.model_key
             FROM model_results mr
             WHERE mr.run_id = ?
               AND ${SCOREABLE_SQL}
             ORDER BY mr.intelligence DESC, LOWER(mr.name) ASC, mr.id ASC
             LIMIT 1
           ),
           error = NULL
       WHERE id = ?`,
    ).bind(
      input.completedAt ?? new Date().toISOString(),
      input.durationMs,
      input.httpStatus,
      input.htmlBytes,
      input.htmlSha256,
      input.htmlGzipBytes,
      input.modelCount,
      input.resultCount,
      runId,
      runId,
    ),
  );
}

export async function failFetchRun(
  env: Bindings,
  runId: number,
  input: {
    error: string;
    durationMs: number;
    httpStatus?: number | null;
    htmlBytes?: number | null;
    htmlSha256?: string | null;
    htmlGzipBytes?: number | null;
  },
): Promise<void> {
  await mutateRuns(
    env,
    env.DB.prepare(
      `UPDATE fetch_runs
       SET status = 'error',
           completed_at = ?,
           duration_ms = ?,
           http_status = COALESCE(?, http_status),
           html_bytes = COALESCE(?, html_bytes),
           html_sha256 = COALESCE(?, html_sha256),
           html_gzip_bytes = COALESCE(?, html_gzip_bytes),
           error = ?
       WHERE id = ?`,
    ).bind(
      new Date().toISOString(),
      input.durationMs,
      input.httpStatus ?? null,
      input.htmlBytes ?? null,
      input.htmlSha256 ?? null,
      input.htmlGzipBytes ?? null,
      input.error.slice(0, 4000),
      runId,
    ),
  );
}

/**
 * Flags runs stuck in 'running' (Worker canceled/timed out before recording
 * an outcome) as errors, annotated with what they managed to store.
 */
export async function markStaleRunningRuns(
  env: Bindings,
  olderThanMs = 20 * 60 * 1000,
): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - olderThanMs).toISOString();
  const nowIso = now.toISOString();
  const result = await mutateRuns(
    env,
    env.DB.prepare(
      `UPDATE fetch_runs
       SET status = 'error',
           completed_at = ?,
           duration_ms = COALESCE(duration_ms, ?),
           error = 'Worker was canceled or timed out before it could record a failure. raw_chunks=' ||
             (SELECT COUNT(*) FROM raw_html_chunks WHERE raw_html_chunks.run_id = fetch_runs.id) ||
             ', model_rows=' ||
             (SELECT COUNT(*) FROM model_results WHERE model_results.run_id = fetch_runs.id)
       WHERE status = 'running' AND started_at < ?`,
    ).bind(nowIso, olderThanMs, cutoff),
  );

  return Number(result.meta.changes ?? 0);
}

/** A run still plausibly executing (started within the last 55 minutes). */
export async function getActiveRun(env: Bindings): Promise<FetchRun | null> {
  const cutoff = new Date(Date.now() - 55 * 60 * 1000).toISOString();
  return env.DB.prepare(
    `SELECT * FROM fetch_runs
     WHERE status = 'running' AND started_at >= ?
     ORDER BY started_at DESC
     LIMIT 1`,
  )
    .bind(cutoff)
    .first<FetchRun>();
}

/**
 * Failed or abandoned runs whose raw HTML made it to storage but whose model
 * rows did not — these can be re-parsed from the stored snapshot.
 */
export async function getRepairableRawRuns(
  env: Bindings,
  limit = 2,
  olderThanMs = 20 * 60 * 1000,
): Promise<FetchRun[]> {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const { results = [] } = await env.DB.prepare(
    `SELECT fr.*
     FROM fetch_runs fr
     WHERE fr.status IN ('running', 'error')
       AND (fr.status = 'error' OR fr.started_at < ?)
       AND fr.http_status BETWEEN 200 AND 299
       AND fr.raw_html_encoding <> 'pruned'
       -- Retrying a quota failure just fills the database again. Keep those
       -- runs as audit records and let the next fresh snapshot replace them.
       AND COALESCE(fr.error, '') NOT LIKE '%Exceeded maximum DB size%'
       AND EXISTS (
         SELECT 1 FROM raw_html_chunks rhc
         WHERE rhc.run_id = fr.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM model_results mr
         WHERE mr.run_id = fr.id
       )
     ORDER BY fr.started_at DESC, fr.id DESC
     LIMIT ?`,
  )
    .bind(cutoff, limit)
    .all<FetchRun>();

  return results;
}

// ---------------------------------------------------------------------------
// Snapshot storage and retention
// ---------------------------------------------------------------------------

export async function storeRawHtmlChunks(
  env: Bindings,
  runId: number,
  chunks: string[],
): Promise<void> {
  await env.DB.prepare("DELETE FROM raw_html_chunks WHERE run_id = ?").bind(runId).run();

  const statements = chunks.map((chunk, index) =>
    env.DB.prepare(
      `INSERT INTO raw_html_chunks (run_id, chunk_index, data, byte_length)
       VALUES (?, ?, ?, ?)`,
    ).bind(runId, index, chunk, chunk.length),
  );

  await batchStatements(env, statements, 50);
}

export async function storeModelResults(
  env: Bindings,
  runId: number,
  results: ParsedModelResult[],
): Promise<number> {
  // Every read path filters on these same fields. Persisting the hundreds of
  // scoreless catalog entries from each hourly manifest only duplicates data
  // that the application can never display, and previously filled free-plan
  // D1 databases long before the run-retention window was reached.
  const storedResults = results.filter(isScoreable);
  if (storedResults.length === 0) {
    throw new Error("Artificial Analysis payload contained no scoreable model results");
  }

  await env.DB.prepare("DELETE FROM score_snapshots WHERE run_id = ?").bind(runId).run();
  // A run newer than a snapshot is not part of it, so the usual hourly insert
  // keeps every history projection; only replacing a covered run drops them.
  await env.DB.prepare(
    "DELETE FROM model_summary_snapshots WHERE bucket_id = ? AND last_run_id >= ?",
  )
    .bind(Math.floor(runId / 50), runId)
    .run();
  await env.DB.prepare("DELETE FROM model_timeline_snapshots WHERE last_run_id >= ?")
    .bind(runId)
    .run();
  await env.DB.prepare("DELETE FROM model_results WHERE run_id = ?").bind(runId).run();

  const statements = storedResults.map((result) =>
    env.DB.prepare(
      `INSERT INTO model_results (
        run_id, model_key, source_id, slug, name, short_name,
        creator_name, creator_slug, release_date, knowledge_cutoff_date,
        total_cost, input_cost, output_cost, reasoning_cost, answer_cost,
        cost_per_task, input_cost_per_task, output_cost_per_task,
        reasoning_cost_per_task, answer_cost_per_task, time_per_task,
        intelligence, agentic, mmmu, price_input_1m, price_output_1m,
        active_params, is_open_weights, is_reasoning, raw_result_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(run_id, model_key) DO UPDATE SET
        source_id = excluded.source_id,
        slug = excluded.slug,
        name = excluded.name,
        short_name = excluded.short_name,
        creator_name = excluded.creator_name,
        creator_slug = excluded.creator_slug,
        release_date = excluded.release_date,
        knowledge_cutoff_date = excluded.knowledge_cutoff_date,
        total_cost = excluded.total_cost,
        input_cost = excluded.input_cost,
        output_cost = excluded.output_cost,
        reasoning_cost = excluded.reasoning_cost,
        answer_cost = excluded.answer_cost,
        cost_per_task = excluded.cost_per_task,
        input_cost_per_task = excluded.input_cost_per_task,
        output_cost_per_task = excluded.output_cost_per_task,
        reasoning_cost_per_task = excluded.reasoning_cost_per_task,
        answer_cost_per_task = excluded.answer_cost_per_task,
        time_per_task = excluded.time_per_task,
        intelligence = excluded.intelligence,
        agentic = excluded.agentic,
        mmmu = excluded.mmmu,
        price_input_1m = excluded.price_input_1m,
        price_output_1m = excluded.price_output_1m,
        active_params = excluded.active_params,
        is_open_weights = excluded.is_open_weights,
        is_reasoning = excluded.is_reasoning,
        raw_result_json = excluded.raw_result_json`,
    ).bind(
      runId,
      result.modelKey,
      result.sourceId,
      result.slug,
      result.name,
      result.shortName,
      result.creatorName,
      result.creatorSlug,
      result.releaseDate,
      result.cutoffDate,
      result.totalCost,
      result.inputCost,
      result.outputCost,
      result.reasoningCost,
      result.answerCost,
      result.costPerTask,
      result.inputCostPerTask,
      result.outputCostPerTask,
      result.reasoningCostPerTask,
      result.answerCostPerTask,
      result.timePerTask,
      result.intelligence,
      result.agentic,
      result.mmmu,
      result.priceInput1m,
      result.priceOutput1m,
      result.activeParams,
      boolToInt(result.isOpenWeights),
      boolToInt(result.isReasoning),
      // The exact source HTML is already retained in compressed chunks. The
      // per-row JSON duplicates most of every manifest and was the largest
      // contributor to D1 growth; normalized columns contain every field the
      // application reads.
      "{}",
    ),
  );

  statements.push(bumpRunsRevision(env));

  try {
    await batchStatements(env, statements, 80);
  } catch (error) {
    // batchStatements uses several transactions for large manifests. If a
    // later batch fails (for example at the D1 size limit), do not strand the
    // earlier batches and permanently consume the remaining free pages.
    try {
      await env.DB.prepare("DELETE FROM model_results WHERE run_id = ?").bind(runId).run();
    } catch (cleanupError) {
      console.warn(`Could not clean partial model rows for run ${runId}`, cleanupError);
    }
    throw error;
  }

  return storedResults.length;
}

export async function getRawHtmlBase64Chunks(env: Bindings, runId: number): Promise<string[]> {
  const { results = [] } = await env.DB.prepare(
    `SELECT data FROM raw_html_chunks
     WHERE run_id = ?
     ORDER BY chunk_index ASC`,
  )
    .bind(runId)
    .all<{ data: string }>();

  return results.map((row) => row.data);
}

export type PruneStoredRunDataInput = {
  keepRuns?: number;
  keepRawRuns?: number;
  keepRawResultRuns?: number;
  maxModelRowsPerPass?: number;
  maxRunsPerPass?: number;
};

export type PruneStoredRunDataResult = {
  deletedRuns: number;
  deletedRawChunks: number;
  deletedIncompleteResults: number;
  deletedUnscoreableResults: number;
  prunedRunMetadata: number;
  prunedRawResultJson: number;
};

/**
 * Keeps D1 below its size limits: exact raw HTML survives for recent runs and
 * normalized score history survives the longest. It also drains duplicate raw
 * JSON and unscoreable rows written by older deployments. Model-row cleanup is
 * deliberately incremental so recovery cannot exhaust D1's free-plan daily
 * write allowance.
 *
 * Defaults: 72 raw-HTML runs and a rolling window of about 900 runs.
 */
export async function pruneStoredRunData(
  env: Bindings,
  input: PruneStoredRunDataInput = {},
): Promise<PruneStoredRunDataResult> {
  const keepRuns = positiveLimit(input.keepRuns, DEFAULT_KEEP_RUNS);
  const keepRawRuns = Math.min(positiveLimit(input.keepRawRuns, DEFAULT_KEEP_RAW_RUNS), keepRuns);
  const keepRawResultRuns = Math.min(
    positiveLimit(input.keepRawResultRuns, DEFAULT_KEEP_RAW_RESULT_RUNS),
    keepRuns,
  );
  let modelRowsRemaining = positiveLimit(input.maxModelRowsPerPass, DEFAULT_MODEL_MAINTENANCE_ROWS);
  const maxRunsPerPass = positiveLimit(input.maxRunsPerPass, DEFAULT_DELETE_RUNS_PER_PASS);

  const deletedRawChunks = await env.DB.prepare(
    `DELETE FROM raw_html_chunks
     WHERE run_id NOT IN (
       SELECT id FROM fetch_runs
       ORDER BY started_at DESC, id DESC
       LIMIT ?
     )`,
  )
    .bind(keepRawRuns)
    .run();

  const prunedRunMetadata = await mutateRuns(
    env,
    env.DB.prepare(
      `UPDATE fetch_runs
       SET raw_html_encoding = 'pruned'
       WHERE raw_html_encoding <> 'pruned'
         AND id NOT IN (
           SELECT id FROM fetch_runs
           ORDER BY started_at DESC, id DESC
           LIMIT ?
         )`,
    ).bind(keepRawRuns),
  );

  // Delete at most one complete old snapshot before row-level cleanup. A
  // cascade releases contiguous table/index pages, which is the reliable way
  // to recover when SQLite has reached its maximum page count. Replacing one
  // legacy 500+ row snapshot with a scoreable-only snapshot also steadily
  // reduces the live data set without bursting D1's daily write allowance.
  const deletedRunsResult = await mutateRuns<{ id: number }>(
    env,
    env.DB.prepare(
      `DELETE FROM fetch_runs
       WHERE id IN (
         SELECT id
         FROM fetch_runs
         WHERE id NOT IN (
           SELECT id FROM fetch_runs
           ORDER BY started_at DESC, id DESC
           LIMIT ?
         )
         ORDER BY started_at ASC, id ASC
         LIMIT ?
       )
       RETURNING id`,
    ).bind(keepRuns, maxRunsPerPass),
  );
  const deletedRuns = deletedRunsResult.results?.length ?? 0;
  if (deletedRuns > 0) modelRowsRemaining = 0;

  // Deletes release whole SQLite pages that can be reused even when the D1
  // file is already at its hard size limit. Start with legacy catalog rows;
  // unlike shrinking TEXT in-place, this creates room for the next snapshot.
  // The matching sparse partial index makes an empty-backlog pass read zero
  // model rows instead of scanning the entire history every hour.
  const deletedUnscoreableResults = await runLimitedModelMutation(
    env,
    `DELETE FROM model_results
     WHERE id IN (
       SELECT mr.id
       FROM model_results mr
       WHERE EXISTS (
         SELECT 1 FROM fetch_runs fr
         WHERE fr.id = mr.run_id AND fr.status IN ('success', 'error')
       )
         AND ${UNSCOREABLE_SQL}
       ORDER BY mr.run_id ASC, mr.id ASC
       LIMIT ?
     )`,
    modelRowsRemaining,
  );
  modelRowsRemaining -= deletedUnscoreableResults;

  // Remove rows left by a failed multi-batch write. They are neither a
  // successful snapshot nor repairable while any partial rows remain.
  const deletedIncompleteResults = await runLimitedModelMutation(
    env,
    `DELETE FROM model_results
     WHERE id IN (
       SELECT mr.id
       FROM model_results mr
       WHERE mr.run_id IN (
         SELECT fr.id FROM fetch_runs fr
         WHERE fr.status = 'error' AND fr.result_count = 0
       )
       ORDER BY mr.run_id ASC, mr.id ASC
       LIMIT ?
     )`,
    modelRowsRemaining,
  );
  modelRowsRemaining -= deletedIncompleteResults;

  // Compact legacy scoreable payloads after page-releasing work. New rows no
  // longer store this duplicate JSON, so this backlog only decreases. Its
  // sparse partial index likewise makes completed cleanup cheap to recheck.
  const prunedRawResultJson = await runLimitedModelMutation(
    env,
    `UPDATE model_results
     SET raw_result_json = '{}'
     WHERE id IN (
       SELECT mr.id
       FROM model_results mr
       WHERE mr.raw_result_json <> '{}'
         AND ${SCOREABLE_SQL}
         AND mr.run_id NOT IN (
           SELECT id FROM fetch_runs
           ORDER BY started_at DESC, id DESC
           LIMIT ?
         )
       ORDER BY mr.run_id ASC, mr.id ASC
       LIMIT ?
     )`,
    modelRowsRemaining,
    keepRawResultRuns,
  );

  return {
    deletedRuns,
    deletedRawChunks: dbChanges(deletedRawChunks),
    deletedIncompleteResults,
    deletedUnscoreableResults,
    prunedRunMetadata: dbChanges(prunedRunMetadata),
    prunedRawResultJson,
  };
}

// ---------------------------------------------------------------------------
// Read queries
// ---------------------------------------------------------------------------

export async function getRun(env: Bindings, runId: number): Promise<FetchRun | null> {
  return env.DB.prepare("SELECT * FROM fetch_runs WHERE id = ?").bind(runId).first<FetchRun>();
}

export async function getRuns(env: Bindings, limit = 100): Promise<FetchRun[]> {
  return cachedRead(["runs-v1", limit], 60, () =>
    readRunsSnapshot(env, `runs-v1:${limit}`, async () => {
      const { results = [] } = await env.DB.prepare(
        `SELECT * FROM fetch_runs
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
        .bind(limit)
        .all<FetchRun>();
      return results;
    }),
  );
}

export async function getLatestSuccessfulRun(env: Bindings): Promise<FetchRun | null> {
  const rows = await readRows<FetchRun>(
    env,
    `SELECT * FROM fetch_runs
     WHERE status = 'success'
       AND default_winner_model_key IS NOT NULL
     ORDER BY completed_at DESC, id DESC
     LIMIT 1`,
  );
  return rows[0] ?? null;
}

export async function getResultsForRun(env: Bindings, runId: number): Promise<ParsedModelResult[]> {
  const results = await readRows<ModelResultRow>(
    env,
    `SELECT * FROM model_results
     WHERE run_id = ?`,
    [runId],
  );

  // Sorting in SQL would read every row a second time through the sorter.
  return results
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(rowToModelResult);
}

export async function getModelSummaries(env: Bindings): Promise<ModelSummary[]> {
  return cachedRead(["model-summaries-v3"], 5 * 60, () =>
    readRunsSnapshot(env, "model-summaries-v1", async () => {
      // Not the edge-cached list: a stale one would be persisted as current.
      const runs = await readSuccessfulRuns(env);
      const runsById = new Map(runs.map((run) => [run.id, run]));
      // Load all compact bucket aggregates in one query. First-time backfill then
      // needs at most two queries per bucket, below the free per-request limit.
      const { results: stored = [] } = await env.DB.prepare(
        "SELECT bucket_id, run_ids, data FROM model_summary_snapshots",
      )
        .bind()
        .all<{ bucket_id: number; run_ids: string; data: string }>();
      const snapshots = new Map(stored.map((row) => [row.bucket_id, row]));
      const buckets = batchRunIds(runs.map((run) => run.id));
      const all: BucketSummary[] = [];
      let writesRemaining = Math.max(0, 44 - buckets.length);
      for (const ids of buckets) {
        const bucketId = Math.floor(ids[0] / 50);
        const runIds = JSON.stringify(ids);
        const snapshot = snapshots.get(bucketId);
        let summaries: BucketSummary[] = snapshot ? JSON.parse(snapshot.data) : [];
        if (snapshot?.run_ids !== runIds) {
          // The newest bucket gains and the oldest loses a run every hour. Read
          // model rows only for runs the aggregate has not seen; run_bits is
          // enough to subtract pruned ones. Older rows without it are rebuilt.
          const known = new Set<number>(
            snapshot && summaries[0]?.run_bits !== undefined ? JSON.parse(snapshot.run_ids) : [],
          );
          const missing = ids.filter((id) => !known.has(id));
          summaries = mergeSummaries([
            ...retainRuns(
              summaries,
              ids.map((id) => runsById.get(id)!),
            ),
            ...(missing.length > 0 ? await aggregateRuns(env, missing) : []),
          ]);
          try {
            if (writesRemaining > 0) {
              writesRemaining--;
              await env.DB.prepare(
                `INSERT INTO model_summary_snapshots (bucket_id, run_ids, last_run_id, data)
                 SELECT ?, ?, id, ? FROM fetch_runs WHERE id = ?
                 ON CONFLICT(bucket_id) DO UPDATE SET
                   run_ids = excluded.run_ids,
                   last_run_id = excluded.last_run_id,
                   data = excluded.data`,
              )
                .bind(bucketId, runIds, JSON.stringify(summaries), ids[ids.length - 1])
                .run();
            }
          } catch (error) {
            console.warn("Could not persist model summaries", error);
          }
        }
        all.push(...summaries);
      }
      return mergeSummaries(all)
        .map(({ run_bits: _, ...summary }) => summary)
        .sort((a, b) => a.name.localeCompare(b.name));
    }),
  );
}

/** A bucket's aggregate; bit `run_id % 50` of run_bits marks each sampled run. */
type BucketSummary = ModelSummary & { run_bits?: number };

/** Aggregate in SQL: expanding scoring snapshots here would cost Worker CPU. */
async function aggregateRuns(env: Bindings, ids: number[]): Promise<BucketSummary[]> {
  // Unary + keeps the planner on the primary key; the status index would walk
  // every successful run for each bucket.
  const { results = [] } = await env.DB.prepare(
    `SELECT mr.model_key, mr.name, COUNT(*) AS samples, MAX(fr.completed_at) AS latest_at,
            SUM(1 << (mr.run_id % 50)) AS run_bits
     FROM model_results mr
     JOIN fetch_runs fr ON fr.id = mr.run_id
     WHERE mr.run_id IN (${ids.map(() => "?").join(", ")})
       AND +fr.status = 'success'
       AND ${SCOREABLE_SQL}
     GROUP BY mr.model_key`,
  )
    .bind(...ids)
    .all<BucketSummary>();
  return results;
}

/** Narrows one bucket's aggregates to the runs that still exist. */
function retainRuns(summaries: BucketSummary[], runs: TimelineRun[]): BucketSummary[] {
  return summaries.flatMap((summary) => {
    const retained = { ...summary, samples: 0, latest_at: null as string | null, run_bits: 0 };
    for (const run of runs) {
      // Arithmetic, because JavaScript's bitwise operators stop at 32 bits.
      const bit = 2 ** (run.id % 50);
      if (Math.floor((summary.run_bits ?? 0) / bit) % 2 === 0) continue;
      retained.samples++;
      retained.run_bits += bit;
      if ((run.completed_at ?? "") > (retained.latest_at ?? "")) {
        retained.latest_at = run.completed_at;
      }
    }
    return retained.samples > 0 ? [retained] : [];
  });
}

/** Sums aggregates of disjoint runs; the latest sample supplies the name. */
function mergeSummaries(summaries: BucketSummary[]): BucketSummary[] {
  const models = new Map<string, BucketSummary>();
  for (const summary of summaries) {
    const previous = models.get(summary.model_key);
    if (!previous) {
      models.set(summary.model_key, { ...summary });
      continue;
    }
    previous.samples += summary.samples;
    previous.run_bits = (previous.run_bits ?? 0) + (summary.run_bits ?? 0);
    if ((summary.latest_at ?? "") > (previous.latest_at ?? "")) {
      previous.name = summary.name;
      previous.latest_at = summary.latest_at;
    }
  }
  return [...models.values()];
}

/**
 * One model's full history. The persisted part is extended with only the rows
 * inserted since: model_results ids always grow, even when an old run is repaired.
 */
export async function getTimelineForModel(
  env: Bindings,
  modelKey: string,
  limit = 1000,
): Promise<TimelineResult[]> {
  const timeline = await cachedRead(["model-timeline-v1", modelKey], 5 * 60, async () => {
    const snapshot = await env.DB.prepare(
      `SELECT last_result_id, data, (SELECT MIN(started_at) FROM fetch_runs) AS oldest_started_at
       FROM model_timeline_snapshots
       WHERE model_key = ?`,
    )
      .bind(modelKey)
      .first<{ last_result_id: number; data: string; oldest_started_at: string }>();
    // Retention always removes the oldest runs first.
    const stored = snapshot
      ? (JSON.parse(await gunzipBase64ChunksToString([snapshot.data])) as TimelineResult[]).filter(
          (row) => row.runStartedAt >= snapshot.oldest_started_at,
        )
      : [];

    const { results: added = [] } = await env.DB.prepare(
      `SELECT
          mr.*,
          fr.status AS timeline_run_status,
          fr.id AS timeline_run_id,
          fr.started_at AS timeline_started_at,
          fr.completed_at AS timeline_completed_at
       FROM model_results mr
       JOIN fetch_runs fr ON fr.id = mr.run_id
       WHERE mr.model_key = ?
         AND mr.id > ?
         AND ${SCOREABLE_SQL}
       ORDER BY mr.id ASC`,
    )
      .bind(modelKey, snapshot?.last_result_id ?? 0)
      .all<ModelResultRow & TimelineColumns & { timeline_run_status: FetchRunStatus }>();

    // Rows of an unfinished run may still count later, so stop persisting there.
    const unfinished = added.findIndex((row) => row.timeline_run_status !== "success");
    const settled = unfinished < 0 ? added : added.slice(0, unfinished);
    if (settled.length >= TIMELINE_SNAPSHOT_ROWS) {
      const rows = [...stored, ...settled.map(rowToTimelineResult)];
      try {
        const { chunks } = await gzipStringToBase64Chunks(JSON.stringify(rows));
        await env.DB.prepare(
          `INSERT INTO model_timeline_snapshots (model_key, last_result_id, last_run_id, data)
           SELECT ?, ?, id, ? FROM fetch_runs WHERE id = ?
           ON CONFLICT(model_key) DO UPDATE SET
             last_result_id = excluded.last_result_id,
             last_run_id = excluded.last_run_id,
             data = excluded.data`,
        )
          .bind(
            modelKey,
            settled[settled.length - 1].id,
            chunks.join(""),
            Math.max(...rows.map((row) => row.runId)),
          )
          .run();
      } catch (error) {
        console.warn("Could not persist model timeline", error);
      }
    }

    return [
      ...stored,
      ...added.filter((row) => row.timeline_run_status === "success").map(rowToTimelineResult),
    ].sort(
      (a, b) => (a.runCompletedAt ?? "").localeCompare(b.runCompletedAt ?? "") || a.runId - b.runId,
    );
  });

  return timeline.slice(0, limit);
}

export async function getSuccessfulTimelineRuns(
  env: Bindings,
  limit = 500,
): Promise<TimelineRun[]> {
  const runs = await cachedRead(["successful-runs-v1"], 60, () => readSuccessfulRuns(env));
  return runs.slice(0, limit);
}

/** Every retained successful run, newest first, without the per-data-center cache. */
async function readSuccessfulRuns(env: Bindings): Promise<TimelineRun[]> {
  return readRunsSnapshot(env, "successful-runs-v1", async () => {
    const { results = [] } = await env.DB.prepare(
      `SELECT fr.id, fr.started_at, fr.completed_at
       FROM fetch_runs fr
       WHERE fr.status = 'success'
         AND fr.default_winner_model_key IS NOT NULL
       ORDER BY fr.completed_at DESC, fr.id DESC`,
    )
      .bind()
      .all<TimelineRun>();
    return results;
  });
}

/**
 * Precomputed winners for the default intelligence/raw/score view. Keeping the
 * winning model key on each run turns the home page's usual 500-run history
 * from a scan of every model snapshot into indexed point lookups.
 */
export async function getDefaultWinnerTimeline(
  env: Bindings,
  limit = 500,
): Promise<TimelineResult[]> {
  // One snapshot of the whole retained window serves every requested limit.
  const winners = await cachedRead(["default-winners-v1"], 5 * 60, () =>
    readRunsSnapshot(env, "default-winners-v1", async () => {
      const { results = [] } = await env.DB.prepare(
        `SELECT
            mr.run_id,
            mr.model_key,
            mr.name,
            mr.creator_name,
            mr.release_date,
            mr.total_cost,
            mr.cost_per_task,
            mr.time_per_task,
            mr.intelligence,
            mr.agentic,
            mr.mmmu,
            fr.id AS timeline_run_id,
            fr.started_at AS timeline_started_at,
            fr.completed_at AS timeline_completed_at
         FROM fetch_runs fr
         JOIN model_results mr
           ON mr.run_id = fr.id
          AND mr.model_key = fr.default_winner_model_key
         WHERE fr.status = 'success'
           AND fr.default_winner_model_key IS NOT NULL
         ORDER BY fr.completed_at DESC, fr.id DESC`,
      )
        .bind()
        .all<ScoreModelResultRow & TimelineColumns>();
      return results;
    }),
  );

  return winners.slice(0, limit).map(rowToScoreTimelineResult);
}

/**
 * Scoreable results for a batch of runs. Selects only the columns scoring
 * needs — fetching full rows for many runs at once overruns D1's response
 * size limits (callers batch run ids for the same reason).
 */
export async function getTimelineResultsForRuns(
  env: Bindings,
  runIds: number[],
  writeBudget = { remaining: 1 },
): Promise<TimelineResult[]> {
  const ids = [...new Set(runIds)]
    .filter((id) => Number.isInteger(id) && id > 0)
    .sort((a, b) => a - b);
  if (ids.length === 0) return [];

  return cachedRead(["score-snapshots-v1", ids], 24 * 60 * 60, async () => {
    // On a miss, aggregate only that run's scoring columns. CASE avoids touching
    // model_results at all when the durable snapshot exists, even in a cold PoP.
    // Unary + keeps the planner on the primary key; the status index would walk
    // every successful run for each 50-run bucket.
    const { results: snapshots = [] } = await env.DB.prepare(
      `SELECT fr.id AS timeline_run_id,
              fr.started_at AS timeline_started_at,
              fr.completed_at AS timeline_completed_at,
              ss.data,
              CASE WHEN ss.run_id IS NULL THEN (
                SELECT json_group_array(json_object(
                  'run_id', mr.run_id,
                  'model_key', mr.model_key,
                  'name', mr.name,
                  'creator_name', mr.creator_name,
                  'release_date', mr.release_date,
                  'total_cost', mr.total_cost,
                  'cost_per_task', mr.cost_per_task,
                  'time_per_task', mr.time_per_task,
                  'intelligence', mr.intelligence,
                  'agentic', mr.agentic,
                  'mmmu', mr.mmmu
                ))
                FROM model_results mr
                WHERE mr.run_id = fr.id AND ${SCOREABLE_SQL}
              ) END AS models_json
       FROM fetch_runs fr
       LEFT JOIN score_snapshots ss ON ss.run_id = fr.id
       WHERE fr.id IN (${ids.map(() => "?").join(", ")})
         AND +fr.status = 'success'`,
    )
      .bind(...ids)
      .all<{ data: string | null; models_json: string | null } & TimelineColumns>();

    const rows: Array<ScoreModelResultRow & TimelineColumns> = [];
    const bindings: (number | string)[] = [];
    for (const snapshot of snapshots) {
      const json =
        snapshot.data === null
          ? snapshot.models_json!
          : await gunzipBase64ChunksToString([snapshot.data]);
      const models: ScoreModelResultRow[] = JSON.parse(json);
      for (const model of models) {
        rows.push({
          ...model,
          timeline_run_id: snapshot.timeline_run_id,
          timeline_started_at: snapshot.timeline_started_at,
          timeline_completed_at: snapshot.timeline_completed_at,
        });
      }
      if (snapshot.data === null && writeBudget.remaining > 0) {
        const { chunks } = await gzipStringToBase64Chunks(json);
        bindings.push(snapshot.timeline_run_id, chunks.join(""));
      }
    }

    if (bindings.length > 0 && writeBudget.remaining > 0) {
      writeBudget.remaining--;
      // Backfill legacy/new runs on first access. One statement for the bucket
      // (at most 100 binds) keeps even a cold 900-run history below 50 queries.
      // SELECT also tolerates retention deleting a run between read and write.
      try {
        await env.DB.prepare(
          `WITH snapshots(run_id, data) AS (
             VALUES ${Array.from({ length: bindings.length / 2 }, () => "(?, ?)").join(", ")}
           )
           INSERT INTO score_snapshots (run_id, data)
           SELECT fr.id, ss.data FROM snapshots ss
           JOIN fetch_runs fr ON fr.id = ss.run_id
           WHERE fr.status = 'success'
           ON CONFLICT(run_id) DO NOTHING`,
        )
          .bind(...bindings)
          .run();
      } catch (error) {
        // A size/write limit must not fail an otherwise successful page read.
        console.warn("Could not persist scoring snapshots", error);
      }
    }

    return rows
      .sort(
        (a, b) =>
          (a.timeline_completed_at ?? "").localeCompare(b.timeline_completed_at ?? "") ||
          a.timeline_run_id - b.timeline_run_id ||
          a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
      )
      .map(rowToScoreTimelineResult);
  });
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

type TimelineColumns = {
  timeline_run_id: number;
  timeline_started_at: string;
  timeline_completed_at: string | null;
};

type ScoreModelResultRow = {
  run_id: number;
  model_key: string;
  name: string;
  creator_name: string | null;
  release_date: string | null;
  total_cost: number | null;
  cost_per_task: number | null;
  time_per_task: number | null;
  intelligence: number | null;
  agentic: number | null;
  mmmu: number | null;
};

function rowToModelResult(row: ModelResultRow): ParsedModelResult {
  return {
    modelKey: row.model_key,
    sourceId: row.source_id,
    slug: row.slug,
    name: row.name,
    shortName: row.short_name,
    creatorName: row.creator_name,
    creatorSlug: row.creator_slug,
    releaseDate: row.release_date,
    cutoffDate: row.knowledge_cutoff_date,
    totalCost: row.total_cost,
    inputCost: row.input_cost,
    outputCost: row.output_cost,
    reasoningCost: row.reasoning_cost,
    answerCost: row.answer_cost,
    costPerTask: row.cost_per_task,
    inputCostPerTask: row.input_cost_per_task,
    outputCostPerTask: row.output_cost_per_task,
    reasoningCostPerTask: row.reasoning_cost_per_task,
    answerCostPerTask: row.answer_cost_per_task,
    timePerTask: row.time_per_task,
    intelligence: row.intelligence,
    agentic: row.agentic,
    mmmu: row.mmmu,
    priceInput1m: row.price_input_1m,
    priceOutput1m: row.price_output_1m,
    activeParams: row.active_params,
    isOpenWeights: intToBool(row.is_open_weights),
    isReasoning: intToBool(row.is_reasoning),
    rawResultJson: row.raw_result_json,
  };
}

function rowToTimelineResult(row: ModelResultRow & TimelineColumns): TimelineResult {
  return {
    ...rowToModelResult(row),
    runId: row.timeline_run_id,
    runStartedAt: row.timeline_started_at,
    runCompletedAt: row.timeline_completed_at,
  };
}

/** Expands the narrow scoring projection back to the full result shape. */
function rowToScoreTimelineResult(row: ScoreModelResultRow & TimelineColumns): TimelineResult {
  return {
    modelKey: row.model_key,
    sourceId: null,
    slug: null,
    name: row.name,
    shortName: null,
    creatorName: row.creator_name,
    creatorSlug: null,
    releaseDate: row.release_date,
    cutoffDate: null,
    totalCost: row.total_cost,
    inputCost: null,
    outputCost: null,
    reasoningCost: null,
    answerCost: null,
    costPerTask: row.cost_per_task,
    inputCostPerTask: null,
    outputCostPerTask: null,
    reasoningCostPerTask: null,
    answerCostPerTask: null,
    timePerTask: row.time_per_task,
    intelligence: row.intelligence,
    agentic: row.agentic,
    mmmu: row.mmmu,
    priceInput1m: null,
    priceOutput1m: null,
    activeParams: null,
    isOpenWeights: null,
    isReasoning: null,
    rawResultJson: "",
    runId: row.timeline_run_id,
    runStartedAt: row.timeline_started_at,
    runCompletedAt: row.timeline_completed_at,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Stable, bounded buckets shared by winner and model-summary history reads. */
export function batchRunIds(runIds: number[]): number[][] {
  const batches = new Map<number, number[]>();
  for (const id of [...new Set(runIds)].sort((a, b) => a - b)) {
    // At most 50 ids per D1 query, below its bind/response size limits. Unlike
    // slicing the newest-first list, adding a run does not shift every batch.
    const bucket = Math.floor(id / 50);
    const ids = batches.get(bucket);
    if (ids) ids.push(id);
    else batches.set(bucket, [id]);
  }
  return [...batches.values()];
}

/** Share query data across HTML/API routes and arbitrary scoring options. */
async function readRows<T>(
  env: Bindings,
  query: string,
  bindings: (string | number)[] = [],
  ttlSeconds = 60,
): Promise<T[]> {
  return cachedRead([query, bindings], ttlSeconds, async () => {
    const { results = [] } = await env.DB.prepare(query)
      .bind(...bindings)
      .all<T>();
    return results;
  });
}

/**
 * Lists derived from fetch_runs change at most a few times per hour, yet every
 * data center rebuilds them on each cache expiry. Persist the built list and
 * reuse it until mutateRuns() moves the revision on.
 */
async function readRunsSnapshot<T>(env: Bindings, key: string, load: () => Promise<T>): Promise<T> {
  const { results = [] } = await env.DB.prepare(
    "SELECT key, revision, data FROM read_snapshots WHERE key IN (?, ?)",
  )
    .bind(RUNS_REVISION_KEY, key)
    .all<{ key: string; revision: number; data: string }>();
  const revision = results.find((row) => row.key === RUNS_REVISION_KEY)?.revision ?? 0;
  const snapshot = results.find((row) => row.key === key);
  if (snapshot?.revision === revision) {
    return JSON.parse(await gunzipBase64ChunksToString([snapshot.data])) as T;
  }

  // The revision was read first: a run changing meanwhile outdates this copy.
  const value = await load();
  try {
    const { chunks } = await gzipStringToBase64Chunks(JSON.stringify(value));
    await env.DB.prepare(
      `INSERT INTO read_snapshots (key, revision, data) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET revision = excluded.revision, data = excluded.data`,
    )
      .bind(key, revision, chunks.join(""))
      .run();
  } catch (error) {
    console.warn("Could not persist read snapshot", error);
  }
  return value;
}

/** Outdates every readRunsSnapshot() copy; batch it with the change it announces. */
function bumpRunsRevision(env: Bindings): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO read_snapshots (key, revision, data) VALUES (?, 1, '')
     ON CONFLICT(key) DO UPDATE SET revision = revision + 1`,
  ).bind(RUNS_REVISION_KEY);
}

/** Every write to fetch_runs goes through here, or persisted lists would go stale. */
async function mutateRuns<T = unknown>(
  env: Bindings,
  statement: D1PreparedStatement,
): Promise<D1Result<T>> {
  const [result] = await env.DB.batch<T>([statement, bumpRunsRevision(env)]);
  return result;
}

async function runLimitedModelMutation(
  env: Bindings,
  query: string,
  limit: number,
  ...leadingBindings: unknown[]
): Promise<number> {
  if (limit <= 0) return 0;

  const result = await env.DB.prepare(query)
    .bind(...leadingBindings, limit)
    .run();
  return dbChanges(result);
}

async function batchStatements(
  env: Bindings,
  statements: D1PreparedStatement[],
  groupSize: number,
): Promise<void> {
  for (let i = 0; i < statements.length; i += groupSize) {
    await env.DB.batch(statements.slice(i, i + groupSize));
  }
}

function boolToInt(value: boolean | null): number | null {
  return value == null ? null : value ? 1 : 0;
}

function intToBool(value: number | null): boolean | null {
  return value == null ? null : Boolean(value);
}

function dbChanges(result: D1Result): number {
  return Number(result.meta.changes ?? 0);
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}
