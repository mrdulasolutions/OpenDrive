// Run Worker SQL and transactional batches against a fresh in-memory database.
// Node's built-in SQLite is available in CI. It is outside the Worker types.
const sqlite: string = "node:sqlite";
const { DatabaseSync } = await import(sqlite);
export const db = new DatabaseSync(":memory:");
function prepare(sql: string, params: unknown[] = []) {
  function execute() {
    const results = db.prepare(sql).all(...params);
    return { results, meta: db.prepare("SELECT changes() AS changes").get() };
  }
  return {
    bind: (...args: unknown[]) => prepare(sql, args),
    all: execute, run: execute, first: () => execute().results[0] ?? null,
  };
}
export const DB = {
  prepare,
  batch: (statements: ReturnType<typeof prepare>[]) => {
    db.exec("BEGIN");
    try {
      const results = statements.map((s) => s.run());
      db.exec("COMMIT");
      return results;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
} as unknown as D1Database;
