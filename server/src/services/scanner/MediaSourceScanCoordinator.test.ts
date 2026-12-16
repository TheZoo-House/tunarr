import { Mutex } from 'async-mutex';
import { performance } from 'node:perf_hooks';
import { describe, expect, test, vi } from 'vitest';
import type { MediaSourceDB } from '../../db/mediaSourceDB.ts';
import type {
  IWorkerPool,
  QueueTaskOptions,
} from '../../interfaces/IWorkerPool.ts';
import type { ReconcileProgramDurationsTask } from '../../tasks/ReconcileProgramDurationsTask.ts';
import { workBetween } from '../../util/activeWork.ts';
import type { EntityMutex } from '../EntityMutex.ts';
import { MediaSourceScanCoordinator } from './MediaSourceScanCoordinator.ts';
import { MediaSourceProgressService } from './MediaSourceProgressService.ts';

vi.mock('../Scheduler.ts', () => ({ GlobalScheduler: { runTask: vi.fn() } }));

type RunScan = (options: QueueTaskOptions) => Promise<unknown>;

function makeCoordinator(runScan: RunScan) {
  const progress = new MediaSourceProgressService();
  const queueTask = vi.fn(
    (_request: unknown, _timeout?: number | null, options?: QueueTaskOptions) =>
      runScan(options ?? {}),
  );
  const coordinator = new MediaSourceScanCoordinator(
    {
      getLibrary: vi.fn().mockResolvedValue({
        uuid: 'library-1',
        name: 'Anime Shows',
        mediaType: 'shows',
        unavailableSince: null,
        mediaSource: { type: 'jellyfin' },
      }),
      getById: vi.fn().mockResolvedValue({
        uuid: 'source-1',
        name: 'Home Movies',
        type: 'local',
        mediaType: 'movies',
      }),
    } as unknown as MediaSourceDB,
    {
      getLockForLibrary: vi.fn().mockResolvedValue(new Mutex()),
      getLockForMediaSource: vi.fn().mockResolvedValue(new Mutex()),
    } as unknown as EntityMutex,
    progress,
    () => ({ queueTask }) as unknown as IWorkerPool,
    () => ({}) as ReconcileProgramDurationsTask,
  );
  return { coordinator, progress, queueTask };
}

function activeWorkNow() {
  const now = performance.now();
  return workBetween(now, now);
}

describe('MediaSourceScanCoordinator', () => {
  test('records a library scan as active work while it runs', async () => {
    let active: string[] = [];
    const { coordinator } = makeCoordinator(() => {
      active = activeWorkNow();
      return Promise.resolve();
    });

    await expect(
      coordinator.add({ libraryId: 'library-1', forceScan: false }),
    ).resolves.toBe(true);
    await coordinator.awaitAllFinished();

    expect(active).toContain('Library scan: Anime Shows');
  });

  test('records a local media source scan as active work while it runs', async () => {
    let active: string[] = [];
    const { coordinator } = makeCoordinator(() => {
      active = activeWorkNow();
      return Promise.resolve();
    });

    await expect(
      coordinator.addLocal({ mediaSourceId: 'source-1', forceScan: false }),
    ).resolves.toBe(true);
    await coordinator.awaitAllFinished();

    expect(active).toContain('Media source scan: Home Movies');
  });

  test('queues the scan with no deadline', async () => {
    const { coordinator, queueTask } = makeCoordinator(() => Promise.resolve());

    await coordinator.add({ libraryId: 'library-1', forceScan: true });
    await coordinator.awaitAllFinished();

    expect(queueTask).toHaveBeenCalledWith(
      {
        type: 'scan',
        target: {
          kind: 'library',
          libraryId: 'library-1',
          force: true,
          pathFilter: undefined,
          quick: undefined,
        },
      },
      null,
      expect.anything(),
    );
  });

  test("a worker's scan progress reaches the progress service", async () => {
    let seen: unknown;
    const { coordinator, progress } = makeCoordinator(({ onEvent }) => {
      onEvent?.({ kind: 'scanStart', id: 'library-1' });
      onEvent?.({ kind: 'scanProgress', id: 'library-1', percentComplete: 40 });
      seen = progress.getScanProgress('library-1');
      return Promise.resolve();
    });

    await coordinator.add({ libraryId: 'library-1', forceScan: false });
    await coordinator.awaitAllFinished();

    expect(seen).toMatchObject({ state: 'in_progress', percentComplete: 40 });
  });

  test('a scan whose worker exits does not stay in progress', async () => {
    const { coordinator, progress } = makeCoordinator(({ onEvent }) => {
      onEvent?.({ kind: 'scanStart', id: 'library-1' });
      return Promise.reject(new Error('Worker exited'));
    });

    await coordinator.add({ libraryId: 'library-1', forceScan: false });
    await vi.waitFor(() =>
      expect(progress.getScanProgress('library-1')).toEqual({
        state: 'not_scanning',
      }),
    );
  });
});
