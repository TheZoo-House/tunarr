import Sqlite from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { withImmediateTransactions } from './immediateTransactions.ts';

let dir: string | undefined;

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function connections() {
  dir = mkdtempSync(join(tmpdir(), 'immediate-tx-'));
  const file = join(dir, 'db.sqlite');
  const open = () => {
    const db = new Sqlite(file, { timeout: 50 });
    db.pragma('journal_mode = WAL');
    return db;
  };
  const ours = withImmediateTransactions(open());
  ours.exec('create table t (x integer)');
  return { ours, other: open() };
}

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

    expect(ours.prepare('select x from t').all()).toEqual([{ x: 2 }]);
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

    expect(ours.prepare('select x from t').all()).toEqual([{ x: 2 }]);
  });
});
