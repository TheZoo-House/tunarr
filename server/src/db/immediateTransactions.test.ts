import Sqlite from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { DBAccess } from './DBAccess.ts';
import { withImmediateTransactions } from './immediateTransactions.ts';
import { withSlowQueryLog } from './slowQueryLog.ts';

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function dbFile() {
  const dir = mkdtempSync(join(tmpdir(), 'immediate-tx-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'db.sqlite');
}

function open(file: string) {
  const db = new Sqlite(file, { timeout: 50 });
  cleanups.push(() => {
    db.close();
  });
  db.pragma('journal_mode = WAL');
  return db;
}

function connections() {
  const file = dbFile();
  const ours = withImmediateTransactions(open(file));
  ours.exec('create table t (x integer)');
  return { ours, other: open(file) };
}

const rows = (db: Sqlite.Database) => db.prepare('select x from t').all();

// A worker's connection commits between this connection's read and its
// write. A deferred transaction then fails with SQLITE_BUSY_SNAPSHOT, which
// the busy timeout does not cover.
describe('withImmediateTransactions', () => {
  test('a Kysely-style begin holds the write lock from its first read', () => {
    const { ours, other } = connections();

    ours.prepare('begin').run();
    ours.prepare('select count(*) from t').get();
    expect(() => other.prepare('insert into t values (1)').run()).toThrow(
      /locked|busy/i,
    );
    ours.prepare('insert into t values (2)').run();
    ours.prepare('commit').run();

    expect(rows(ours)).toEqual([{ x: 2 }]);
  });

  test('a Drizzle-style deferred transaction holds the write lock from its first read', () => {
    const { ours, other } = connections();

    ours
      .transaction(() => {
        ours.prepare('select count(*) from t').get();
        expect(() => other.prepare('insert into t values (1)').run()).toThrow(
          /locked|busy/i,
        );
        ours.prepare('insert into t values (2)').run();
      })
      .deferred();

    expect(rows(ours)).toEqual([{ x: 2 }]);
  });

  test('rolls back a failed transaction and keeps savepoints for nested ones', () => {
    const { ours } = connections();
    const insert = (x: number) =>
      ours.prepare('insert into t values (?)').run(x);

    ours.transaction(() => {
      insert(1);
      expect(() =>
        ours.transaction(() => {
          insert(2);
          throw new Error('inner');
        })(),
      ).toThrow('inner');
    })();
    expect(() =>
      ours.transaction(() => {
        insert(3);
        throw new Error('outer');
      })(),
    ).toThrow('outer');

    expect(rows(ours)).toEqual([{ x: 1 }]);
    expect(ours.inTransaction).toBe(false);
  });

  // Waiting for another thread's batch blocks the event loop, so the stall
  // log has to be able to name it.
  test('sends the begin through the slow-query log wrapped inside it', () => {
    const logged: string[] = [];
    let clock = 0;
    const ours = withImmediateTransactions(
      withSlowQueryLog(open(dbFile()), {
        thresholdMs: 1,
        now: () => (clock += 10),
        onSlowQuery: ({ sql }) => logged.push(sql),
      }),
    );

    ours.transaction(() => {})();

    expect(logged).toContain('begin immediate');
  });

  test('every database connection Tunarr opens uses it', async () => {
    const file = dbFile();
    const conn = DBAccess.instance.getOrCreateConnection(file);
    cleanups.push(() => DBAccess.instance.closeConnection(file));
    conn.sqlite.exec('create table t (x integer)');
    const other = open(file);

    conn.sqlite
      .transaction(() => {
        expect(() => other.prepare('insert into t values (1)').run()).toThrow(
          /locked|busy/i,
        );
      })
      .deferred();
  });
});
