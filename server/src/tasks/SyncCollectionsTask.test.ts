import { describe, expect, test, vi } from 'vitest';
import type { MediaSourceDB } from '../db/mediaSourceDB.ts';
import type { IWorkerPool } from '../interfaces/IWorkerPool.ts';
import { SyncCollectionsTask } from './SyncCollectionsTask.ts';

describe('SyncCollectionsTask', () => {
  // A collection sync writes every collection's membership, which would stall
  // streams if it ran on the HTTP thread.
  test('syncs each remote source on a worker with no deadline', async () => {
    const queueTask = vi.fn(() => Promise.resolve());
    const task = new SyncCollectionsTask(
      {
        getAll: () =>
          Promise.resolve([
            { uuid: 'plex-1', type: 'plex', name: 'Plex' },
            { uuid: 'local-1', type: 'local', name: 'Local' },
          ]),
      } as unknown as MediaSourceDB,
      () => ({ queueTask }) as unknown as IWorkerPool,
    );

    expect((await task.run()).isSuccess()).toBe(true);

    expect(queueTask.mock.calls).toEqual([
      [
        {
          type: 'scan',
          target: { kind: 'collections', mediaSourceId: 'plex-1' },
        },
        null,
      ],
    ]);
  });
});
