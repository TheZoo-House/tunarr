import type Sqlite from 'better-sqlite3';

const PlainBegin = /^\s*begin\s*(transaction\s*)?;?\s*$/i;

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
 * covers both. Nested transactions still use savepoints.
 */
export function withImmediateTransactions(
  db: Sqlite.Database,
): Sqlite.Database {
  const proxy: Sqlite.Database = new Proxy(db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') {
        return value;
      }
      switch (prop) {
        case 'prepare':
          return function immediatePrepare(source: string) {
            return target.prepare(
              PlainBegin.test(source) ? 'begin immediate' : source,
            );
          };
        case 'transaction':
          return function immediateTransaction<
            F extends Parameters<Sqlite.Database['transaction']>[0],
          >(fn: F) {
            const tx = target.transaction(fn);
            const immediate: Sqlite.Transaction<F>['immediate'] = (...args) =>
              tx.immediate(...args);
            const exclusive: Sqlite.Transaction<F>['exclusive'] = (...args) =>
              tx.exclusive(...args);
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
