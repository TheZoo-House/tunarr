# Zoo fork update to v2026.10.4

Branch: `zoo/update-v2026.10.4`.

Merged upstream `v2026.10.4` at `3a7a24d4496ecda08a8f6e234ac5f33eb38e43d7` into the latest fork release, `zoo-v2026.10.2-zoo.2` at `0eb0b50335b2c13be9851a2c823a59e5c165b89c`.

## Result

- Retained quick Plex scans, automatic credit skipping, live-edge playlists, virtual subtitle serving, sparse-subtitle startup, credit-aware reconciliation, transport discontinuity signaling, and presentation-end tracking.
- Consolidated the original subtitle alignment implementation with upstream's equivalent implementation. Kept upstream's newer subtitle offsets and discontinuity parsing alongside the fork's follow-up fixes.
- Preserved upstream's scan-lock polling and optional channel startTime updates. Adapted the credit-skip scheduling regression to custom-show slots, which replace movie slots upstream.
- Retained the fork image publishing workflow. No release tag, image publication, or deployment was performed.
- Included two subsequent upstream fixes: shell navigation target typing from `de196bef786f80468d4444a9a0f5530aba5b94e1`, and VAAPI probe environment preservation from `965cc0dee4b0c58699ae9d03bf7747d0f5a81083`, including its regression test.

## Database compatibility

Upstream keeps its `0053_real_raza.sql` index migration and `migration1791321608` registration. The fork's SQL file is now `0054_auto_skip_credits.sql`, with its deployed `migration1791922388` registration and original journal timestamp preserved. Its SQL is byte-identical to the deployed file. Existing fork databases therefore do not replay the column additions.

Generated a combined 0054 snapshot from the merged schema on top of upstream's 0053 snapshot. A subsequent drizzle-kit generation reports no schema changes.

Removed the early return from `DrizzleMigrator.migrateTo` that ignored missing earlier migrations when the requested target had already executed. Pending migrations are now calculated through that target in one place. The unknown-migration guard remains enabled.

New regression coverage extends the existing DBAccess suite. It checks the earlier missing index through migrateToLatest, upgrades stock and fork schema fixtures, preserves channel name/duration/startTime and enabled fork credit skipping, checks both fork columns and the upstream index, verifies both migration identities, checks SQLite integrity, and verifies repeat migration runs are no-ops. The earlier-missing-migration test failed before the fix and passed afterwards. Fresh schema creation is exercised by the suite's bootstrap-generated template.

## Validation

Passed:

- Frozen-lockfile dependency installation.
- `pnpm turbo build`, including shared types, shared utilities, server, and web typechecks.
- Server typecheck and production web bundle.
- OpenAPI and web client regeneration.
- Changed-file lint. Two warnings remain in imported upstream files, settings.tsx and RandomSlotTable.tsx.
- Focused fork regression suite: 18 files, 260 tests passed, 2 existing skips.
- Web unit suite: 35 files, 268 tests passed.
- Web Storybook browser suite: 9 files, 59 tests passed.
- Shared utility suite: 3 files, 100 tests passed.
- Actual FFmpeg HLS boundary suite: 4 tests passed. Covers transcoded and direct-copy program boundaries plus two retained spans of one source separated by a credit interval. Checks exact decoded frame counts, increasing DTS, strict decoding, HLS discontinuities, and MPEG-TS discontinuity flags. Evidence was retained outside the repository.

The full server suite reports 2,218 passed, 5 failed, and 4 skipped. All five failing tests reproduce against an untouched checkout of upstream v2026.10.4:

- ArtworkService: both credentialed-URL tests time out.
- imageFileLookup: the exact-case duplicate test fails on this filesystem.
- TimeSlotService: per-slot pad alignment and multi-day duration assertions fail.

The baseline comparison ran all three affected test files and reported the same five failures, with 98 passing tests. No timeout, assertion, or skip was relaxed to hide these failures.

## Review and limits

Reviewed the reconciled stream route, subtitle session and mutator, scanner context, channel update handling, scheduler integration, migration registrations, and migration snapshots. The update extends the existing owners and components; it adds no new production helper, component, or runtime dependency beyond upstream's release changes.

Codex reconciled the merge, wrote the migration regression coverage and migrator fix, and extended the existing FFmpeg boundary test. The original working checkout and its untracked review documents were preserved. This validation does not establish acceptance on the NAS or a physical Apple TV. Production database replacement, release publication, and device acceptance were not performed.
