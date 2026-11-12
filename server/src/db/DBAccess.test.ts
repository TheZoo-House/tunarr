import fs from 'node:fs/promises';
import path from 'node:path';
import tmp from 'tmp-promise';
import { test as baseTest, describe, expect } from 'vitest';
import { bootstrapTunarr } from '../bootstrap.ts';
import { setGlobalOptionsUnchecked } from '../globals.ts';
import { DatabaseSchemaTooNewError } from '../migration/DatabaseSchemaTooNewError.ts';
import { copyPreMigratedDb } from '../testing/testDbFactory.ts';
import { DBAccess } from './DBAccess.ts';

type Fixture = {
  dbDir: string;
};

const test = baseTest.extend<Fixture>({
  dbDir: async ({}, use) => {
    const dbResult = await tmp.dir({ unsafeCleanup: true });
    await copyPreMigratedDb(dbResult.path);
    const opts = setGlobalOptionsUnchecked({
      database: dbResult.path,
      log_level: 'error',
      verbose: 0,
    });
    await bootstrapTunarr(opts);
    await use(dbResult.path);
    await DBAccess.instance.closeConnection(path.join(dbResult.path, 'db.db'));
    await dbResult.cleanup();
  },
});

function recordMigration(dbPath: string, name: string) {
  const conn = DBAccess.instance.getOrCreateConnection(dbPath);
  conn.sqlite
    .prepare('INSERT INTO migrations (name, timestamp) VALUES (?, ?)')
    .run(name, new Date().toISOString());
}

async function preMigrationSnapshots(dbDir: string) {
  const entries = await fs.readdir(dbDir);
  return entries.filter((entry) => entry.includes('-pre-migration-'));
}

describe('migrateExistingDatabase - downgrade guard', () => {
  test('refuses a database carrying migrations this build does not know', async ({
    dbDir,
  }) => {
    const dbPath = path.join(dbDir, 'db.db');
    recordMigration(dbPath, '9999_from_the_future');

    await expect(
      DBAccess.instance.migrateExistingDatabase(dbPath),
    ).rejects.toThrow(DatabaseSchemaTooNewError);
  });

  test('names the offending migration so the message is actionable', async ({
    dbDir,
  }) => {
    const dbPath = path.join(dbDir, 'db.db');
    recordMigration(dbPath, '9999_from_the_future');

    await expect(
      DBAccess.instance.migrateExistingDatabase(dbPath),
    ).rejects.toThrow(/9999_from_the_future/);
  });

  test('stays out of the way of an up to date database', async ({ dbDir }) => {
    const dbPath = path.join(dbDir, 'db.db');

    await expect(
      DBAccess.instance.migrateExistingDatabase(dbPath),
    ).resolves.toBeUndefined();
  });

  test('takes no snapshot when there is nothing to migrate', async ({
    dbDir,
  }) => {
    const dbPath = path.join(dbDir, 'db.db');

    await DBAccess.instance.migrateExistingDatabase(dbPath);

    expect(await preMigrationSnapshots(dbDir)).toHaveLength(0);
  });
});

describe('fork upgrade compatibility', () => {
  const indexName = 'program_grouping_media_source_library_external_key_index';
  const indexMigration = 'migration1791321608';
  const creditMigration = 'migration1791922388';

  test('applies an earlier missing migration when the latest is already applied', async ({
    dbDir,
  }) => {
    const conn = DBAccess.instance.getOrCreateConnection(
      path.join(dbDir, 'db.db'),
    );
    conn.sqlite.exec(`DROP INDEX ${indexName}`);
    conn.sqlite
      .prepare('DELETE FROM migrations WHERE name = ?')
      .run(indexMigration);

    const result = await conn.getDrizzleMigrator().migrateToLatest();

    expect(result.error).toBeUndefined();
    expect(result.results).toEqual([
      expect.objectContaining({
        migrationName: indexMigration,
        status: 'Success',
      }),
    ]);
    expect(
      conn.sqlite
        .prepare('SELECT name FROM sqlite_master WHERE name = ?')
        .get(indexName),
    ).toBeDefined();
  });

  for (const source of ['stock', 'fork', 'stock-current']) {
    test(`upgrades a ${source} database without losing channel settings or replaying migrations`, async ({
      dbDir,
    }) => {
      const dbPath = path.join(dbDir, 'db.db');
      const conn = DBAccess.instance.getOrCreateConnection(dbPath);
      conn.sqlite.exec(`
        INSERT INTO channel (
          uuid, number, name, duration, start_time, guide_minimum_duration,
          icon, offline, transcode_config_id, auto_skip_credits
        ) VALUES ('retained', 100, 'Retained channel', 123456, 60000, 0,
          '{}', '{}', 'retained-config', 1)
      `);
      if (source === 'stock') {
        conn.sqlite.exec('ALTER TABLE channel DROP COLUMN auto_skip_credits');
        conn.sqlite.exec('ALTER TABLE program_chapter DROP COLUMN is_final');
        conn.sqlite
          .prepare('DELETE FROM migrations WHERE name = ?')
          .run(creditMigration);
      } else {
        conn.sqlite.exec(`DROP INDEX ${indexName}`);
        conn.sqlite
          .prepare('DELETE FROM migrations WHERE name = ?')
          .run(indexMigration);
      }

      if (source !== 'stock-current') {
        // Recreate the schema of the previous stable and Zoo releases.
        conn.sqlite.exec('ALTER TABLE channel DROP COLUMN use_etv_next');
        conn.sqlite.exec(
          'ALTER TABLE custom_show DROP COLUMN stream_selection_profile_id',
        );
        conn.sqlite.exec(
          'ALTER TABLE stream_selection_profiles DROP COLUMN locked',
        );
        conn.sqlite
          .prepare('DELETE FROM migrations WHERE name IN (?, ?)')
          .run('migration1792324263', 'migration1793564678');
      } else {
        conn.sqlite.exec('ALTER TABLE channel DROP COLUMN auto_skip_credits');
        conn.sqlite.exec('ALTER TABLE program_chapter DROP COLUMN is_final');
        conn.sqlite
          .prepare('DELETE FROM migrations WHERE name = ?')
          .run(creditMigration);
      }

      await DBAccess.instance.migrateExistingDatabase(dbPath);

      expect(conn.sqlite.pragma('table_info(channel)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'use_etv_next' }),
        ]),
      );
      expect(conn.sqlite.pragma('table_info(custom_show)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'stream_selection_profile_id' }),
        ]),
      );
      expect(
        conn.sqlite.pragma('table_info(stream_selection_profiles)'),
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'locked' })]),
      );
      expect(await conn.unknownAppliedMigrations()).toEqual([]);
      expect(await conn.pendingDatabaseMigrations()).toEqual([]);
      expect(
        conn.sqlite
          .prepare('SELECT name FROM sqlite_master WHERE name = ?')
          .get(indexName),
      ).toBeDefined();
      expect(conn.sqlite.pragma('table_info(program_chapter)')).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'is_final' })]),
      );
      expect(
        conn.sqlite
          .prepare(
            'SELECT name, duration, start_time, auto_skip_credits FROM channel WHERE uuid = ?',
          )
          .get('retained'),
      ).toEqual({
        name: 'Retained channel',
        duration: 123456,
        start_time: 60000,
        auto_skip_credits: source === 'fork' ? 1 : 0,
      });
      const applied = conn.sqlite
        .prepare('SELECT * FROM migrations ORDER BY name')
        .all();
      expect(applied).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: indexMigration }),
          expect.objectContaining({ name: creditMigration }),
        ]),
      );
      expect(
        (await conn.getDrizzleMigrator().migrateToLatest()).results,
      ).toEqual([]);
      await DBAccess.instance.migrateExistingDatabase(dbPath);
      expect(
        conn.sqlite.prepare('SELECT * FROM migrations ORDER BY name').all(),
      ).toEqual(applied);
      expect(conn.sqlite.pragma('quick_check', { simple: true })).toBe('ok');
    });
  }
});

describe('database backup rotation', () => {
  test('keeps the newest three of each backup pool', async ({ dbDir }) => {
    const plant = async (name: string) =>
      fs.writeFile(path.join(dbDir, name), 'not a real database');

    // Interleaved so an implementation that rotated one combined pool would
    // drop pre-migration snapshots that this one must keep.
    for (const stamp of [1, 2, 3, 4, 5]) {
      await plant(`db-176000000000${stamp}.bak`);
      await plant(`db-pre-migration-176000000000${stamp}.bak`);
    }

    const opts = setGlobalOptionsUnchecked({
      database: dbDir,
      log_level: 'error',
      verbose: 0,
    });
    await bootstrapTunarr(opts);

    const remaining = await fs.readdir(dbDir);
    expect(remaining.filter((e) => e.match(/^db-\d+\.bak$/))).toHaveLength(3);
    expect(await preMigrationSnapshots(dbDir)).toHaveLength(3);
    // The newest of each pool survives.
    expect(remaining).toContain('db-1760000000005.bak');
    expect(remaining).toContain('db-pre-migration-1760000000005.bak');
  });
});

describe('migrateExistingDatabase - pre-migration snapshot', () => {
  test('snapshots the database before applying a pending migration', async ({
    dbDir,
  }) => {
    const dbPath = path.join(dbDir, 'db.db');
    const conn = DBAccess.instance.getOrCreateConnection(dbPath);

    // Make the most recent migration look unapplied so there is real work to do.
    const newest = conn.sqlite
      .prepare(
        'SELECT name FROM migrations ORDER BY timestamp DESC, name DESC LIMIT 1',
      )
      .get() as { name: string };
    conn.sqlite
      .prepare('DELETE FROM migrations WHERE name = ?')
      .run(newest.name);

    try {
      await DBAccess.instance.migrateExistingDatabase(dbPath);
    } catch {
      // Re-running an already-applied migration may fail. The snapshot is taken
      // before any of that, which is the point being asserted.
    }

    expect(await preMigrationSnapshots(dbDir)).toHaveLength(1);
  });
});

describe('init - connection reuse', () => {
  test('a second init for the same database reuses the live connection', async ({
    dbDir,
  }) => {
    const dbPath = path.join(dbDir, 'db.db');
    const live = DBAccess.instance.getConnection(dbPath);
    expect(live).toBeDefined();

    const reinitialized = DBAccess.init(dbPath);

    // init() used to build a second Connection for the same file and replace
    // the map entry, abandoning the previous sqlite handle without closing it.
    expect(reinitialized).toBe(live);
    expect(DBAccess.instance.getConnection(dbPath)).toBe(live);
  });
});
