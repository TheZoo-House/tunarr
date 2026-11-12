# Zoo fork update to v2026.11.2

Upstream stable: `v2026.11.2`, `5b1af265ad055728529f212e41f532428b68fa92`.
Previous Zoo release: `zoo-v2026.10.4-zoo.1`, `5a829873c36220af98ee39c7e4efb6dc2c738196`.
Release branch: `zoo/update-v2026.11.2`.
Release tag: `zoo-v2026.11.2-zoo.1`.

## Retained changes

- Quick Plex scans, including changed-show lookup and protection against marking unlisted items missing.
- Per-channel credit skipping, retained scenes, scheduling, playback identity, and duration reconciliation.
- Normal HLS readiness with sparse subtitles or no remaining cues after seeking. Direct-v2 still requires its physical subtitle playlist.
- Deployed credit migration identity and the migrator's ability to apply earlier missing migrations.
- Zoo image publication, using upstream's FFmpeg `8.1.2-8` base.

The scan routes extend upstream's existing `queueScans` helper. Credit preparation remains in `prepareCreditLineup` and `prepareCreditItem`. Existing library actions and channel controls are extended; no parallel UI component or domain type was added. The library switches to its existing compact presentation below the large breakpoint so names and scan actions remain visible at tablet and phone widths.

Upstream now owns live-edge playlist selection, generated WebVTT window serving, MPEG-TS restart signaling, and the replacement segment-end and audio encoder lead calculation. Its original subtitle alignment, VAAPI environment fix, and navigation typing are also retained without a separate fork implementation. The removed `GetLastPtsDuration` implementation is not restored.

The new ErsatzTV Next dynamic resolver independently skipped retained scenes shorter than one second. Its existing acceptance check now preserves positive-duration program items carrying credit-skip metadata. Generic short-tail limits and callback budgets remain enforced.

## Database compatibility

Upstream keeps its 0054 and 0055 migrations. The deployed credit SQL is byte-identical under `0056_auto_skip_credits.sql`, with the original `migration1791922388` registration and journal timestamp. A new snapshot extends upstream 0055. Drizzle generation reports no remaining schema changes.

The existing DBAccess owner suite covers old stock, old fork, and current stock schemas, preserved settings, both upstream additions, migration identities, earlier missing migrations, repeat idempotence, and SQLite integrity. An additional isolated acceptance check created a database using the actual previous Zoo release, inserted retained channel settings with credit skipping enabled, and upgraded it with this checkout. Settings survived, the credit identity stayed recognized, subsequent migrations were no-ops, and integrity_check returned `ok`.

## Validation

- Frozen-lockfile installation with Node 22.20.0 and pinned pnpm 12.15.0.
- All package builds, including server and web typechecks, and the production web bundle passed.
- OpenAPI and web client regenerated from the merged API.
- Full web suite, including Chromium stories: 638 passed.
- Shared suite: 104 passed.
- Full server suite: 2,998 passed, 1 failed, 4 skipped. The exact-case image lookup failure reproduces on an untouched v2026.11.2 checkout on this case-insensitive filesystem: 40 passed and the same 1 failed. No assertion, timeout, skip, or threshold was weakened.
- Focused final regression suite: 103 passed, including opted-in real FFmpeg sparse-subtitle readiness checks.
- Real FFmpeg boundary and encoder-lead checks: 7 passed. These cover transcode, direct-copy, credit-skip boundaries, decoded frame counts, transport signaling, packet order, and encoder delay.
- Regression negatives: 6 failures against unpatched upstream proved quick-mode handoff, missing-earlier-migration handling, and sparse-subtitle readiness. The added retained-scene test failed with a 600,000 ms replacement before the ETV check was corrected, then passed with the intended 500 ms scene.
- Changed-file lint and formatting passed.
- Both retained UI controls were viewed at 382x580, 594x368, 385x571, 669x867, and 951x585. Every screenshot was inspected. Library names and all scan actions remain visible; page and library table overflow are absent. The Quick Scan UI request carries quick=true. UI library data used a synthetic Plex response on the isolated local fixture; no real Plex credentials or server were used.

## Review and test audit

Five independent read-only reviews covered behavior/history, maintainability/DRY/UI, contracts/migrations, tests, and runtime/release risks. Findings were fixed: a stale migration test filename and the ETV retained-scene gate. The required channel field was also supplied through the existing story fixture helper.

Contract owners remain DBAccess, scan-route tests, Plex listing tests, credit-skip persistence/playback tests, the channel form test, HLS readiness tests, and the real FFmpeg boundary test. The readiness table no longer repeats two identical empty-cue fixtures under different scenario names. Superseded streaming implementation tests are replaced by upstream's owners, with no old production seams restored. The one-line compact-layout breakpoint is verified by the screenshot matrix rather than a source-text assertion. No tests outside the integration's scope were pruned.

Relative to upstream, before this report, the diff contains 702 added and 55 removed production lines, 2,214 added and 11 removed test lines, plus generated artifacts and documentation. Most code and tests are carried forward from the previous Zoo release.

## Release scope

Publish `ghcr.io/thezoo-house/tunarr:2026.11.2-zoo.1` and `latest` from the release tag. Verify matching digests, embedded source/version metadata, and an offline container version smoke check. Publication does not establish NAS deployment or physical-player acceptance. No production database or running NAS service is changed by this update.
