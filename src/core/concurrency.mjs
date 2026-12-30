/**
 * Run async tasks with a strict concurrency cap (default 4, capped at 1..6)
 * while preserving input order in the returned array.
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(6, Number(concurrency) || 4));
  const results = new Array(list.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= list.length) break;
      results[idx] = await fn(list[idx], idx);
    }
  }

  const workerCount = Math.min(limit, list.length);
  const outcomes = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  const failure = outcomes.find(outcome => outcome.status === "rejected");
  if (failure) throw failure.reason;
  return results;
}
