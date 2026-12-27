import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installReadCache } from "./helpers/cache";
import { Miniflare } from "miniflare";
import type { ParsedModelResult } from "../src/lib/aa";
import {
  completeFetchRun,
  createFetchRun,
  failFetchRun,
  getDefaultWinnerTimeline,
  getModelSummaries,
  getRepairableRawRuns,
  getResultsForRun,
  getRuns,
  getTimelineForModel,
  getTimelineResultsForRuns,
  markStaleRunningRuns,
  pruneStoredRunData,
  storeModelResults,
} from "../src/lib/db";
import { DEFAULT_SCORE_OPTIONS } from "../src/lib/scoring";
import { getWinnerTimeline } from "../src/lib/winners";
import type { Bindings } from "../src/types";

let miniflare: Miniflare;
let db: D1Database;
let env: Bindings;

beforeEach(async () => {
  miniflare = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ["DB"],
  });
  db = await miniflare.getD1Database("DB");
  env = { DB: db } as Bindings;
  await applyMigrations(db);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await miniflare.dispose();
});

describe("model result storage", () => {
  it("stores only rows that can participate in score comparisons", async () => {
    await insertRun(db, 1, "success");

    const stored = await storeModelResults(env, 1, [
      model({ modelKey: "scoreable", rawResultJson: '{"kept":true}' }),
      model({ modelKey: "no-intel", intelligence: null, rawResultJson: '{"kept":false}' }),
      model({ modelKey: "no-cost", costPerTask: null, totalCost: null }),
    ]);

    expect(stored).toBe(1);
    const { results } = await db
      .prepare("SELECT model_key, raw_result_json FROM model_results ORDER BY model_key")
      .all<{ model_key: string; raw_result_json: string }>();
    expect(results).toEqual([{ model_key: "scoreable", raw_result_json: "{}" }]);
  });

  it("records the default winner when a run completes", async () => {
    await insertRun(db, 1, "error", 2);
    await insertRow(
      db,
      1,
      model({ modelKey: "budget", name: "Budget", intelligence: 40, costPerTask: 0.01 }),
    );
    await insertRow(
      db,
      1,
      model({ modelKey: "quality", name: "Quality", intelligence: 70, costPerTask: 1 }),
    );

    await completeFetchRun(env, 1, {
      durationMs: 10,
      httpStatus: 200,
      htmlBytes: 100,
      htmlSha256: "hash",
      htmlGzipBytes: 50,
      modelCount: 2,
      resultCount: 2,
      completedAt: "2026-01-01T00:01:00.000Z",
    });

    const run = await db
      .prepare("SELECT default_winner_model_key FROM fetch_runs WHERE id = 1")
      .first<{ default_winner_model_key: string | null }>();
    expect(run?.default_winner_model_key).toBe("quality");

    const timeline = await getDefaultWinnerTimeline(env, 10);
    expect(timeline.map((row) => [row.runId, row.modelKey])).toEqual([[1, "quality"]]);

    const queries: string[] = [];
    const trackingDb = {
      prepare(query: string) {
        queries.push(query);
        return db.prepare(query);
      },
    } as D1Database;
    const winners = await getWinnerTimeline(
      { DB: trackingDb } as Bindings,
      DEFAULT_SCORE_OPTIONS,
      10,
    );
    expect(winners.map((row) => row.modelKey)).toEqual(["quality"]);
    expect(queries).toHaveLength(1); // the persisted winner list, no model snapshots
  });

  it("removes earlier batches when a later model batch fails", async () => {
    let deleteCalls = 0;
    let batchCalls = 0;
    const failingDb = {
      prepare(query: string) {
        return {
          bind(...values: unknown[]) {
            return {
              query,
              values,
              async run() {
                if (query.startsWith("DELETE FROM model_results")) deleteCalls++;
                return { meta: { changes: 0 } };
              },
            };
          },
        };
      },
      async batch() {
        batchCalls++;
        if (batchCalls === 2) throw new Error("D1_ERROR: Exceeded maximum DB size");
        return [];
      },
    } as unknown as D1Database;
    const results = Array.from({ length: 81 }, (_, index) => model({ modelKey: `model-${index}` }));

    await expect(storeModelResults({ DB: failingDb } as Bindings, 99, results)).rejects.toThrow(
      "Exceeded maximum DB size",
    );
    expect(batchCalls).toBe(2);
    expect(deleteCalls).toBe(2); // initial replacement + failure cleanup
  });
});

describe("cached history reads", () => {
  it("does not repersist stale summary aggregates after a snapshot replacement", async () => {
    const { advance } = installReadCache();
    await insertRun(db, 1, "success");
    await db
      .prepare("UPDATE fetch_runs SET default_winner_model_key = 'original' WHERE id = 1")
      .run();
    await insertRow(db, 1, model({ modelKey: "original" }));
    expect((await getModelSummaries(env)).map((row) => row.model_key)).toEqual(["original"]);

    await storeModelResults(env, 1, [model({ modelKey: "replacement" })]);
    advance(301);
    expect((await getModelSummaries(env)).map((row) => row.model_key)).toEqual(["replacement"]);
  });

  it.each([900, 2000])(
    "backfills %i-run histories within the free-plan query and bind limits",
    async (runCount) => {
      await db
        .prepare(
          `WITH RECURSIVE n(id) AS (
      SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < ${runCount}
    ) INSERT INTO fetch_runs
      (id, source_url, status, started_at, completed_at, parser_version, default_winner_model_key)
      SELECT id, 'test', 'success', '2026-01-01', '2026-01-01', 'test', 'model' FROM n`,
        )
        .run();
      await db
        .prepare(
          `INSERT INTO model_results
      (run_id, model_key, name, cost_per_task, intelligence, raw_result_json)
      SELECT id, 'model', 'Model', 1, 50, '{}' FROM fetch_runs`,
        )
        .run();
      let queries = 0;
      const trackingEnv = {
        DB: {
          prepare(query: string) {
            queries++;
            return {
              bind(...values: unknown[]) {
                expect(values.length).toBeLessThanOrEqual(100);
                return db.prepare(query).bind(...values);
              },
            };
          },
        },
      } as Bindings;

      expect(await getModelSummaries(trackingEnv)).toEqual([
        { model_key: "model", name: "Model", samples: runCount, latest_at: "2026-01-01" },
      ]);
      expect(queries).toBeLessThanOrEqual(50);
      expect(
        await db.prepare("SELECT COUNT(*) AS count FROM model_summary_snapshots").first("count"),
      ).toBeGreaterThan(0);

      queries = 0;
      const winners = await getWinnerTimeline(
        trackingEnv,
        { ...DEFAULT_SCORE_OPTIONS, calc: "div" },
        runCount,
      );
      expect(winners).toHaveLength(runCount);
      expect(queries).toBeLessThanOrEqual(50);
    },
  );

  it("serves history if persistence fails and refreshes replaced snapshots", async () => {
    await insertRun(db, 1, "success");
    await insertRun(db, 2, "error");
    await insertRow(db, 1, model({ modelKey: "original", totalCost: 2, costPerTask: 0.5 }));
    await insertRow(db, 2, model({ modelKey: "failed" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const limitedEnv = {
      DB: {
        prepare(query: string) {
          if (query.includes("INSERT INTO score_snapshots")) {
            return {
              bind: () => ({
                run: async () => {
                  throw new Error("write quota");
                },
              }),
            };
          }
          return db.prepare(query);
        },
      },
    } as Bindings;
    try {
      const first = await getTimelineResultsForRuns(limitedEnv, [1, 2, 999]);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ modelKey: "original", totalCost: 2, costPerTask: 0.5 });
      expect(await getTimelineResultsForRuns(env, [1, 2, 999])).toEqual(first);
      expect(await getTimelineResultsForRuns(env, [1, 2, 999])).toEqual(first);

      await storeModelResults(env, 1, [model({ modelKey: "replacement" })]);
      const replaced = await getTimelineResultsForRuns(env, [1]);
      expect(replaced.map((row) => row.modelKey)).toEqual(["replacement"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps cold winner and summary reads proportional to runs, not model rows", async () => {
    await db
      .prepare(
        `WITH RECURSIVE n(id) AS (
      SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 50
    ) INSERT INTO fetch_runs
      (id, source_url, status, started_at, completed_at, parser_version, default_winner_model_key)
      SELECT id, 'test', 'success', '2026-01-01', '2026-01-01', 'test', 'model-100' FROM n`,
      )
      .run();
    await db
      .prepare(
        `WITH RECURSIVE n(id) AS (
      SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 100
    ) INSERT INTO model_results
      (run_id, model_key, name, cost_per_task, intelligence, raw_result_json)
      SELECT fr.id, 'model-' || n.id, 'Model ' || n.id, 1, n.id, '{}'
      FROM fetch_runs fr CROSS JOIN n`,
      )
      .run();

    let rowsRead = 0;
    let rowsWritten = 0;
    const trackingEnv = {
      DB: {
        prepare(query: string) {
          return {
            bind(...values: unknown[]) {
              const bound = db.prepare(query).bind(...values);
              return {
                async all() {
                  const result = await bound.all();
                  rowsRead += result.meta.rows_read;
                  rowsWritten += result.meta.rows_written;
                  return result;
                },
                async run() {
                  const result = await bound.run();
                  rowsRead += result.meta.rows_read;
                  rowsWritten += result.meta.rows_written;
                  return result;
                },
              };
            },
          };
        },
      },
    } as Bindings;
    const options = { ...DEFAULT_SCORE_OPTIONS, calc: "div" as const };
    const first = await getWinnerTimeline(trackingEnv, options, 50);
    expect(first).toHaveLength(50);
    expect(first.every((row) => row.modelKey === "model-100")).toBe(true);

    // No Workers Cache API: this also represents a different data center or eviction.
    rowsRead = 0;
    rowsWritten = 0;
    expect(await getWinnerTimeline(trackingEnv, options, 50)).toEqual(first);
    expect(rowsRead).toBeLessThan(200);
    expect(rowsWritten).toBe(0);

    const summaries = await getModelSummaries(trackingEnv);
    rowsRead = 0;
    expect(await getModelSummaries(trackingEnv)).toEqual(summaries);
    expect(summaries).toHaveLength(100);
    expect(summaries.every((row) => row.samples === 50)).toBe(true);
    expect(rowsRead).toBeLessThan(200);

    // Persistent snapshots must honor retention even without the edge cache.
    await db.prepare("DELETE FROM fetch_runs WHERE id = 1").run();
    const retained = await getTimelineResultsForRuns(trackingEnv, [1, 2]);
    expect(retained).toHaveLength(100);
    expect(retained.every((row) => row.runId === 2)).toBe(true);
  });

  it("shares snapshots across scoring options and only reloads changed boundary batches", async () => {
    const { advance } = installReadCache();
    const statements = Array.from({ length: 105 }, (_, index) => {
      const id = index + 1;
      return [
        db
          .prepare(
            `INSERT INTO fetch_runs
           (id, source_url, status, started_at, completed_at, parser_version, default_winner_model_key)
           VALUES (?, 'test', 'success', '2026-01-01', '2026-01-01', 'test', 'quality')`,
          )
          .bind(id),
        db
          .prepare(
            `INSERT INTO model_results
           (run_id, model_key, name, cost_per_task, intelligence, raw_result_json)
           VALUES (?, 'quality', 'Quality', 1, 70, '{}'),
                  (?, 'budget', 'Budget', 0.01, 40, '{}')`,
          )
          .bind(id, id),
      ];
    }).flat();
    await db.batch(statements);

    const queries: string[] = [];
    const trackingEnv = {
      DB: {
        prepare(query: string) {
          if (query.trimStart().startsWith("SELECT")) queries.push(query);
          return db.prepare(query);
        },
      },
    } as Bindings;
    const valueOptions = { ...DEFAULT_SCORE_OPTIONS, calc: "div" as const };
    const qualityOptions = { ...DEFAULT_SCORE_OPTIONS, calc: "sub" as const, costWeight: 0 };

    const value = await getWinnerTimeline(trackingEnv, valueOptions, 100);
    expect(value).toHaveLength(100);
    expect(value.every((row) => row.modelKey === "budget")).toBe(true);
    expect(queries).toHaveLength(5); // persisted + fresh run list, three snapshot buckets

    const quality = await getWinnerTimeline(trackingEnv, qualityOptions, 100);
    expect(quality).toHaveLength(100);
    expect(quality.every((row) => row.modelKey === "quality")).toBe(true);
    expect(queries).toHaveLength(5); // different scoring, zero additional D1 reads

    await insertRun(db, 106, "success");
    await insertRow(db, 106, model({ modelKey: "new", intelligence: 80 }));
    await db
      .prepare(
        `UPDATE fetch_runs SET completed_at = '2026-01-02', default_winner_model_key = 'new' WHERE id = 106`,
      )
      .run();
    await outdateSnapshots(db);
    advance(61); // refresh run list; immutable snapshot data stays cached
    queries.length = 0;
    const updated = await getWinnerTimeline(trackingEnv, valueOptions, 100);
    expect(updated).toHaveLength(100);
    expect(updated.at(-1)?.modelKey).toBe("new");
    expect(updated.some((row) => row.runId === 6)).toBe(false);
    expect(queries).toHaveLength(4); // persisted + fresh list, oldest/newest boundary, not the middle

    // Pruned runs must disappear even while their snapshot data is cached.
    await db.prepare("DELETE FROM fetch_runs WHERE id = 60").run();
    await outdateSnapshots(db);
    advance(61);
    const pruned = await getWinnerTimeline(trackingEnv, valueOptions, 100);
    expect(pruned.some((row) => row.runId === 60)).toBe(false);

    queries.length = 0;
    const summaries = await getModelSummaries(trackingEnv);
    expect(summaries.find((row) => row.model_key === "quality")?.samples).toBe(104);
    expect(await getModelSummaries(trackingEnv)).toEqual(summaries);
    // Persisted summaries and run list, bucket aggregates, three new buckets.
    expect(queries).toHaveLength(6);
    advance(3600);
    await getModelSummaries(trackingEnv);
    expect(queries).toHaveLength(7); // only the persisted summaries; no full-history scan
  });

  it("reads a bounded number of rows from a full retention window", async () => {
    await seedHistory(900, 20);
    const { trackingEnv, rowsRead } = trackReads();
    const options = { ...DEFAULT_SCORE_OPTIONS, calc: "div" as const };
    const readAll = async (bindings: Bindings) => ({
      runs: await getRuns(bindings, 250),
      winners: await getDefaultWinnerTimeline(bindings, 500),
      custom: await getWinnerTimeline(bindings, options, 500),
      summaries: await getModelSummaries(bindings),
      timeline: await getTimelineForModel(bindings, "model-20", 2000),
    });
    await readAll(env);

    // The hourly job: drop the oldest run, store a new one.
    await pruneStoredRunData(env, { keepRuns: 899 });
    const runId = await createFetchRun(env, "test", "2026-06-01T00:00:00.000Z");
    await storeModelResults(env, runId, [
      model({ modelKey: "model-20", name: "Model 20 renamed", intelligence: 90 }),
      model({ modelKey: "brand-new", name: "Brand new", intelligence: 95 }),
    ]);
    await completeFetchRun(env, runId, completion("2026-06-01T00:01:00.000Z"));

    // First view after a run: only the new run's model rows, never the 18,000
    // stored ones or a whole 50-run bucket.
    rowsRead();
    await getModelSummaries(trackingEnv);
    expect(rowsRead()).toBeLessThan(1000);
    await getTimelineForModel(trackingEnv, "model-20", 2000);
    expect(rowsRead()).toBeLessThan(10);
    const updated = await readAll(env);

    // Later misses in any data center (there is no Workers cache here).
    rowsRead();
    await getRuns(trackingEnv, 250);
    await getDefaultWinnerTimeline(trackingEnv, 500);
    await getModelSummaries(trackingEnv);
    await getTimelineForModel(trackingEnv, "model-20", 2000);
    expect(rowsRead()).toBeLessThan(20);
    await getWinnerTimeline(trackingEnv, options, 500);
    expect(rowsRead()).toBeLessThanOrEqual(3 * 500 + 10);
    await getResultsForRun(trackingEnv, 500);
    expect(rowsRead()).toBeLessThanOrEqual(20 + 1);

    // The projections must equal what a rebuild from the source rows returns.
    expect(updated.summaries.find((row) => row.model_key === "model-20")).toEqual({
      model_key: "model-20",
      name: "Model 20 renamed",
      samples: 900,
      latest_at: "2026-06-01T00:01:00.000Z",
    });
    expect(updated.summaries.find((row) => row.model_key === "model-1")?.samples).toBe(899);
    expect(updated.timeline.map((row) => row.runId)).toEqual(
      Array.from({ length: 900 }, (_, index) => index + 2),
    );
    for (const table of [
      "read_snapshots",
      "model_summary_snapshots",
      "model_timeline_snapshots",
      "score_snapshots",
    ]) {
      await db.prepare(`DELETE FROM ${table}`).run();
    }
    expect(await readAll(env)).toEqual(updated);
  }, 30_000);

  it("extends summary snapshots written before run_bits existed", async () => {
    await seedHistory(30, 3);
    const summaries = await getModelSummaries(env);
    await db
      .prepare(
        `UPDATE model_summary_snapshots SET data = (
           SELECT json_group_array(json_remove(value, '$.run_bits')) FROM json_each(data)
         )`,
      )
      .run();
    await outdateSnapshots(db);
    expect(await getModelSummaries(env)).toEqual(summaries);

    await pruneStoredRunData(env, { keepRuns: 29 });
    expect((await getModelSummaries(env)).map((row) => row.samples)).toEqual([29, 29, 29]);
  });

  it("adds late and repaired runs to a persisted model timeline", async () => {
    await seedHistory(40, 1);
    await db.prepare("DELETE FROM model_results WHERE run_id = 20").run();
    await db.prepare("UPDATE fetch_runs SET status = 'error' WHERE id = 20").run();
    const runIds = async () =>
      (await getTimelineForModel(env, "model-1", 2000)).map((row) => row.runId);
    const others = Array.from({ length: 40 }, (_, index) => index + 1).filter((id) => id !== 20);
    expect(await runIds()).toEqual(others);

    // An unfinished run is hidden, but must not be skipped once it completes.
    const runId = await createFetchRun(env, "test", "2026-06-01T00:00:00.000Z");
    await storeModelResults(env, runId, [model({ modelKey: "model-1" })]);
    expect(await runIds()).toEqual(others);
    await completeFetchRun(env, runId, completion("2026-06-01T00:01:00.000Z"));
    expect(await runIds()).toEqual([...others, runId]);

    await storeModelResults(env, 20, [model({ modelKey: "model-1" })]);
    await completeFetchRun(env, 20, completion("2026-01-01T20:00:00.000Z"));
    expect(await runIds()).toEqual([...others.slice(0, 19), 20, ...others.slice(19), runId]);
  });

  it("outdates persisted run lists on every run state change", async () => {
    const status = async () => (await getRuns(env, 1)).map((run) => [run.id, run.status]);
    expect(await status()).toEqual([]);
    const first = await createFetchRun(env, "test", "2026-01-01T00:00:00.000Z");
    expect(await status()).toEqual([[first, "running"]]);
    await markStaleRunningRuns(env);
    expect(await status()).toEqual([[first, "error"]]);

    const second = await createFetchRun(env, "test", "2026-01-02T00:00:00.000Z");
    await storeModelResults(env, second, [model()]);
    expect(await status()).toEqual([[second, "running"]]);
    await completeFetchRun(env, second, completion("2026-01-02T00:01:00.000Z"));
    expect(await status()).toEqual([[second, "success"]]);
    await failFetchRun(env, second, { error: "failed", durationMs: 1 });
    expect(await status()).toEqual([[second, "error"]]);

    expect(await getRuns(env, 10)).toHaveLength(2);
    await pruneStoredRunData(env, { keepRuns: 1 });
    expect(await getRuns(env, 10)).toHaveLength(1);
  });
});

describe("storage maintenance", () => {
  it("uses sparse partial indexes for legacy cleanup", async () => {
    const unscoreablePlan = await explainQueryPlan(
      db,
      `SELECT mr.id
       FROM model_results mr
       WHERE EXISTS (
         SELECT 1 FROM fetch_runs fr
         WHERE fr.id = mr.run_id AND fr.status IN ('success', 'error')
       )
         AND (COALESCE(mr.cost_per_task, mr.total_cost) IS NULL
           OR COALESCE(mr.cost_per_task, mr.total_cost) <= 0
           OR mr.intelligence IS NULL)
       ORDER BY mr.run_id ASC, mr.id ASC
       LIMIT 600`,
    );
    const rawJsonPlan = await explainQueryPlan(
      db,
      `SELECT mr.id
       FROM model_results mr
       WHERE mr.raw_result_json <> '{}'
         AND COALESCE(mr.cost_per_task, mr.total_cost) > 0
         AND mr.intelligence IS NOT NULL
       ORDER BY mr.run_id ASC, mr.id ASC
       LIMIT 600`,
    );

    expect(unscoreablePlan).toContain("model_results_unscoreable_cleanup_idx");
    expect(rawJsonPlan).toContain("model_results_raw_json_cleanup_idx");
  });

  it("deletes one complete old snapshot before row-level cleanup", async () => {
    for (let id = 1; id <= 4; id++) {
      await insertRun(db, id, "success", 1, `2026-01-0${id}T00:00:00.000Z`);
      await insertRow(
        db,
        id,
        model({ modelKey: `model-${id}`, intelligence: id === 2 ? null : 50 }),
      );
    }

    const result = await pruneStoredRunData(env, {
      keepRuns: 3,
      keepRawRuns: 3,
      keepRawResultRuns: 3,
      maxModelRowsPerPass: 10,
      maxRunsPerPass: 1,
    });

    expect(result.deletedRuns).toBe(1);
    expect(result.deletedUnscoreableResults).toBe(0);
    expect(await storedKeys(db)).toEqual([
      ["model-2", "{}"],
      ["model-3", "{}"],
      ["model-4", "{}"],
    ]);
  });

  it("uses its bounded row budget for legacy rows, partial rows, then raw JSON", async () => {
    await insertRun(db, 1, "success", 2, "2026-01-01T00:00:00.000Z");
    await insertRun(db, 2, "error", 0, "2026-01-02T00:00:00.000Z");
    await insertRun(db, 3, "success", 1, "2026-01-03T00:00:00.000Z");
    await insertRow(db, 1, model({ modelKey: "old-scoreable", rawResultJson: '{"old":1}' }));
    await insertRow(db, 1, model({ modelKey: "old-unscoreable", intelligence: null }));
    await insertRow(db, 2, model({ modelKey: "partial" }));
    await insertRow(db, 3, model({ modelKey: "new-scoreable", rawResultJson: '{"new":1}' }));

    const first = await pruneStoredRunData(env, {
      keepRuns: 3,
      keepRawRuns: 1,
      keepRawResultRuns: 1,
      maxModelRowsPerPass: 2,
    });

    expect(first.deletedUnscoreableResults).toBe(1);
    expect(first.deletedIncompleteResults).toBe(1);
    expect(first.prunedRawResultJson).toBe(0);
    expect(await storedKeys(db)).toEqual([
      ["old-scoreable", '{"old":1}'],
      ["new-scoreable", '{"new":1}'],
    ]);

    const second = await pruneStoredRunData(env, {
      keepRuns: 3,
      keepRawRuns: 1,
      keepRawResultRuns: 1,
      maxModelRowsPerPass: 1,
    });
    expect(second.prunedRawResultJson).toBe(1);
    expect(await storedKeys(db)).toEqual([
      ["old-scoreable", "{}"],
      ["new-scoreable", '{"new":1}'],
    ]);
  });

  it("does not repeatedly repair runs that failed at the D1 size limit", async () => {
    await insertRun(db, 1, "error", 0, "2026-01-01T00:00:00.000Z", "ordinary failure");
    await insertRun(
      db,
      2,
      "error",
      0,
      "2026-01-02T00:00:00.000Z",
      "Repair failed: D1_ERROR: Exceeded maximum DB size",
    );
    for (const runId of [1, 2]) {
      await db
        .prepare(
          "INSERT INTO raw_html_chunks (run_id, chunk_index, data, byte_length) VALUES (?, 0, 'x', 1)",
        )
        .bind(runId)
        .run();
      await db.prepare("UPDATE fetch_runs SET http_status = 200 WHERE id = ?").bind(runId).run();
    }

    const runs = await getRepairableRawRuns(env, 10);
    expect(runs.map((run) => run.id)).toEqual([1]);
  });
});

async function applyMigrations(database: D1Database): Promise<void> {
  for (const path of [
    "../drizzle/0000_bright_spitfire.sql",
    "../drizzle/0001_grey_jack_flag.sql",
    "../drizzle/0002_nifty_invisible_woman.sql",
    "../drizzle/0003_tan_toxin.sql",
    "../drizzle/0004_durable_history_snapshots.sql",
    "../drizzle/0005_read_snapshots.sql",
  ]) {
    const sql = await readText(new URL(path, import.meta.url));
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) await database.prepare(statement).run();
    }
  }
}

/** Hourly successful runs from 2026-01-01, each holding the same `models` models. */
async function seedHistory(runs: number, models: number): Promise<void> {
  await db
    .prepare(
      `WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < ?)
       INSERT INTO fetch_runs
         (id, source_url, status, started_at, completed_at, parser_version, default_winner_model_key)
       SELECT id, 'test', 'success',
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || id || ' hours'),
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || id || ' hours'),
              'test', 'model-' || ?
       FROM n`,
    )
    .bind(runs, models)
    .run();
  await db
    .prepare(
      `WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < ?)
       INSERT INTO model_results
         (run_id, model_key, name, cost_per_task, intelligence, raw_result_json)
       SELECT fr.id, 'model-' || n.id, 'Model ' || n.id, 1, n.id, '{}'
       FROM fetch_runs fr CROSS JOIN n`,
    )
    .bind(models)
    .run();
}

/** Counts D1's own rows_read; calling rowsRead() returns and resets the total. */
function trackReads() {
  let total = 0;
  const track = (statement: D1PreparedStatement) => {
    const all = async () => {
      const result = await statement.all();
      total += result.meta.rows_read;
      return result;
    };
    return {
      bind: (...values: unknown[]) => track(statement.bind(...values)),
      all,
      run: all,
      first: async () => (await all()).results[0] ?? null,
    };
  };
  return {
    trackingEnv: {
      DB: { prepare: (query: string) => track(db.prepare(query)) },
    } as unknown as Bindings,
    rowsRead() {
      const read = total;
      total = 0;
      return read;
    },
  };
}

/** What the write path does itself; needed after editing fetch_runs directly. */
async function outdateSnapshots(database: D1Database): Promise<void> {
  await database.prepare("DELETE FROM read_snapshots WHERE key <> 'fetch-runs'").run();
}

function completion(completedAt: string) {
  return {
    durationMs: 1,
    httpStatus: 200,
    htmlBytes: 1,
    htmlSha256: "hash",
    htmlGzipBytes: 1,
    modelCount: 1,
    resultCount: 1,
    completedAt,
  };
}

async function readText(url: URL): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(url, "utf8");
}

async function insertRun(
  database: D1Database,
  id: number,
  status: "success" | "error",
  resultCount = 0,
  startedAt = "2026-01-01T00:00:00.000Z",
  error: string | null = null,
): Promise<void> {
  await database
    .prepare(
      `INSERT INTO fetch_runs
       (id, source_url, status, started_at, parser_version, result_count, error)
       VALUES (?, 'https://example.test', ?, ?, 'test', ?, ?)`,
    )
    .bind(id, status, startedAt, resultCount, error)
    .run();
}

async function insertRow(
  database: D1Database,
  runId: number,
  result: ParsedModelResult,
): Promise<void> {
  await database
    .prepare(
      `INSERT INTO model_results
       (run_id, model_key, name, total_cost, cost_per_task, intelligence, raw_result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      runId,
      result.modelKey,
      result.name,
      result.totalCost,
      result.costPerTask,
      result.intelligence,
      result.rawResultJson,
    )
    .run();
}

async function storedKeys(database: D1Database): Promise<[string, string][]> {
  const { results } = await database
    .prepare("SELECT model_key, raw_result_json FROM model_results ORDER BY id")
    .all<{ model_key: string; raw_result_json: string }>();
  return results.map((row) => [row.model_key, row.raw_result_json]);
}

async function explainQueryPlan(database: D1Database, query: string): Promise<string> {
  const { results } = await database
    .prepare(`EXPLAIN QUERY PLAN ${query}`)
    .all<{ detail: string }>();
  return results.map((row) => row.detail).join("\n");
}

function model(overrides: Partial<ParsedModelResult> = {}): ParsedModelResult {
  return {
    modelKey: "model",
    sourceId: null,
    slug: null,
    name: "Model",
    shortName: null,
    creatorName: null,
    creatorSlug: null,
    releaseDate: null,
    cutoffDate: null,
    totalCost: 1,
    inputCost: null,
    outputCost: null,
    reasoningCost: null,
    answerCost: null,
    costPerTask: 0.1,
    inputCostPerTask: null,
    outputCostPerTask: null,
    reasoningCostPerTask: null,
    answerCostPerTask: null,
    timePerTask: null,
    intelligence: 50,
    agentic: null,
    mmmu: null,
    priceInput1m: null,
    priceOutput1m: null,
    activeParams: null,
    isOpenWeights: null,
    isReasoning: null,
    rawResultJson: "{}",
    ...overrides,
  };
}
