import type Sqlite from 'better-sqlite3';

type TransactionFunction = Parameters<Sqlite.Database['transaction']>[0];

/**
 * Makes every transaction on a better-sqlite3 connection take the write lock
 * when it begins.
 *
 * The main thread and the worker threads each hold a connection to the same
 * WAL database and all of them write. A deferred transaction that reads and
 * then writes fails at once with SQLITE_BUSY_SNAPSHOT if another connection
 * committed after its read; the busy timeout does not apply to that error. An
 * immediate transaction waits for the lock at BEGIN, under the busy timeout,
 * and then cannot lose its snapshot.
 *
 * Drizzle begins through better-sqlite3's `transaction()`, deferred unless the
 * caller asks otherwise, and Kysely prepares a plain `begin`, so one wrapper
 * covers both. A top-level transaction sends its own statements through `db`,
 * so a slow-query log wrapped around `db` reports a long wait for the lock.
 * Nested transactions keep better-sqlite3's savepoints.
 */
export function withImmediateTransactions(
  db: Sqlite.Database,
): Sqlite.Database {
  function runImmediate<T>(body: () => T, nested: () => T): T {
    if (db.inTransaction) {
      return nested();
    }
    db.prepare('begin immediate').run();
    try {
      const result = body();
      // Stricter than better-sqlite3, which commits once an async function's
      // synchronous part returns and lets the rest run outside the transaction.
      if (result instanceof Promise) {
        throw new TypeError('Transaction function cannot return a promise');
      }
      db.prepare('commit').run();
      return result;
    } catch (e) {
      // SQLite may already have rolled back, for example on SQLITE_FULL.
      if (db.inTransaction) {
        db.prepare('rollback').run();
      }
      throw e;
    }
  }

  const proxy: Sqlite.Database = new Proxy(db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') {
        return value;
      }
      switch (prop) {
        case 'prepare':
          return function immediatePrepare(source: string) {
            // Kysely's begin. Other code that spells out its own BEGIN keeps
            // it.
            return target.prepare(
              source === 'begin' ? 'begin immediate' : source,
            );
          };
        case 'transaction':
          return function immediateTransaction<F extends TransactionFunction>(
            fn: F,
          ) {
            const nested = target.transaction(fn);
            const immediate: Sqlite.Transaction<F>['immediate'] = (...args) =>
              runImmediate(
                () => fn(...args) as ReturnType<F>,
                () => nested.deferred(...args),
              );
            const exclusive: Sqlite.Transaction<F>['exclusive'] = (...args) =>
              nested.exclusive(...args);
            return Object.assign(immediate, {
              default: immediate,
              deferred: immediate,
              immediate,
              exclusive,
            });
          };
      }
      return function (...args: unknown[]) {
        const result: unknown = Reflect.apply(value, target, args);
        return result === target ? proxy : result;
      };
    },
  });
  return proxy;
}
