# Stream freezes during scheduled library scans

> **Status (12/16/2026):** Step 1 done on Mnemosyne: the database mount now bypasses `/mnt/user` (backup at `updater/remount.20261216091316`). Steps 2 and 3 built on `fix/scan-worker-thread`: library scans, local media source scans, collection syncs, custom show syncs and subtitle extraction run on the worker pool. Next step: release it, then compare a week of stall logs with the table below.

## What production shows

The deployed Zoo build logs event-loop stalls (`Server was blocked for N ms`) and slow queries. Mnemosyne's container logs from 12/09 to 12/16:

- 6,440 stalls of 1 s or more, 693 to 1,091 per day. Together they blocked the server for about 5.6 hours in one week.
- Up to 51 s for one stall. Streams and segment requests wait for the whole block.

| Work running during the stall           | Stalls | Blocked in total | Longest |
| --------------------------------------- | -----: | ---------------: | ------: |
| Library scan: Movies                    |  4,577 |           3.77 h |  16.1 s |
| Library scan: TV Shows                  |    390 |           0.39 h |  17.3 s |
| Movies scan + SyncCollectionsTask       |    516 |           0.59 h |  50.8 s |
| SubtitleExtractorTask (+ XMLTV)         |    524 |           0.38 h |  25.6 s |
| TV scan + ReconcileProgramDurationsTask |    117 |           0.10 h |   8.1 s |

Duration reconciliation is a small share. The library scans are most of it.

Single queries take 1 to 7 s: a show lookup in `scanShow` took 7,178 ms, and an indexed `delete from credit where program_id in (?)` took over 1 s. Every query hits an index (`credit_program_id_idx`, `program_season_uuid_index`, and so on). Scans also skip unchanged items correctly: a normal run rewrites 1 to 8 of 3,938 movies. The work is small, but each query is slow.

## Cause: the database sits behind Unraid's FUSE layer

The container mounts `/mnt/user/appdata/tunarr/nas-config` at `/config/tunarr`. `/mnt/user` is Unraid's `shfs` FUSE filesystem, and the 720 MB `db.db` lives on array disk `disk1`, a parity-protected HDD. Mnemosyne has no SSD pool.

Same 720 MB snapshot, same machine, sqlite 3.53.3:

| Path                        | Cold join over program/artwork/credit | 500 single-row commits (WAL, synchronous=NORMAL) |
| --------------------------- | ------------------------------------: | -----------------------------------------------: |
| `/tmp` (RAM)                |                                0.37 s |                                            26 ms |
| `/mnt/disk1/...` (direct)   |                     1.9 s, then 0.5 s |                                         1,783 ms |
| `/mnt/user/...` (shfs FUSE) |                          2.8 to 3.0 s |                                         3,187 ms |

Warm repeats inside one connection drop to about 0.2 s on any path, so Tunarr's page cache helps once pages are loaded. Cold reads and every commit pay the FUSE and parity cost. better-sqlite3 runs on the main thread, so that time blocks HTTP and stream serving.

## Plan

### 1. Mount the database directory past FUSE (ops, no code)

Change the DockerMan template's `/config/tunarr` host path from `/mnt/user/appdata/tunarr/nas-config` to `/mnt/disk1/appdata/tunarr/nas-config`. It is the same directory, so no data moves. Measured gain: cold reads about 6 times faster, commits about 1.8 times faster.

The file must stay on `disk1`. The `appdata` share must not be moved by mover, which holds while Mnemosyne has no pool. Take a backup and stop the container before the change. After it, compare a week of stall logs with the table above.

### 2. Run library scans on the existing worker thread (built)

This removes scan stalls from the HTTP thread on any disk. Chunking does not: single queries already take seconds.

`TunarrWorker` already boots the full DI container with its own SQLite connection and Meilisearch client (`cli/StartWorkerCommand.ts`). Slot scheduling uses it today through `IWorkerPool.queueTask`.

- Add a `scan-library` worker request. `MediaSourceScanCoordinator.add` and `addLocal` send it in place of calling `scanner.scan` and `collectionScanner.scanLibrary` in-process, when the worker pool is enabled. `NoopWorkerPool` keeps today's in-process path.
- Forward scan progress. The worker's `MediaSourceProgressService` posts `scanStart`, `scanProgress` and `scanEnd` events, and the parent replays them into its own service, which the UI polls.
- Route cancellation to the worker that owns the scan. `queueTask` round-robins today, so the pool must remember the worker per request ID.
- Give scan requests no timeout. The 60 s default would kill every real scan.
- Keep `ReconcileProgramDurationsTask` on the main thread. `LineupRepository` caches each lineup file in `fileDbCache`, so a worker writing lineups would leave the parent's copy stale and let it overwrite the worker's write. Its stalls are 2 % of the total.
- Keep write transactions short in the scanners. The main thread waits on SQLite's lock synchronously, for up to the 5 s `busy_timeout`, so a long worker transaction would move the freeze, not remove it. The scanners' write transactions are synchronous better-sqlite3 calls of at most 100 rows (`ProgramUpsertRepository`), so the main thread waits for one batch at most.
- Reread `settings.json` in the worker before each scan. A worker reads settings once at startup, and the main thread's changes reach it only through the file. A local scan after changing the ffprobe path found 0 of 300 files until the worker reloaded.
- Clear the worker's cached API clients before each job, so a changed URL or token applies at once.

Built as `MediaScanRunner`, which `TunarrWorker` and `NoopWorkerPool` both call, so the in-process path stays the same code. Checked on a dev server with one worker thread and 300 local clips: all 300 found, progress visible through the status API, scanner logs tagged `worker: true`. The same run with the pool off also found 300. On this SSD neither run stalled, so the speedup rests on the production measurements above.

Difficulty: high. It touches the scanner, the worker protocol, the pool and the progress service, and the cross-connection locking needs a real check. The tests are the worker pool suite, the scan coordinator tests, and a lock-contention test with two connections.

### 3. Run the other long jobs on the worker (built)

`SyncCollectionsTask` and `SubtitleExtractorTask` stall too (about 1 h, partly while a movie scan also ran). Custom show sync runs the same scanners. All three now go through the same `scan` worker request, with new target kinds:

- `collections`: `SyncCollectionsTask` queues one job per remote media source.
- `custom-show`: `CustomShowSyncService.syncShow` queues the job, so the scheduled sync and the API's sync both leave the HTTP thread. The per-show lock stays on the main thread, where the API reads it.
- `subtitles`: the guide and lineup caches live on the main thread, so `SubtitleExtractorTask` still picks the programs there. It sends the program list to a worker, which does the program reads, subtitle downloads, extraction and filler list work.

The debug scan route (`api/debugApi.ts`) stays in-process. It is a manual tool.

## Rejected

- **Chunking queries or yielding between items.** A yield helps only when many fast queries add up. Here single queries take 1 to 7 s, so each one still blocks.
- **Bigger page cache or memory map.** Tested on the shfs path: cold reads took 3.8 s with today's settings, 4.8 s with a 256 MB cache and 2.4 s with a 1 GB map, within run-to-run noise. Warm reads were already about 0.2 s.
- **Moving reconciliation to the worker.** It would split lineup writes across two processes with separate in-memory caches.
